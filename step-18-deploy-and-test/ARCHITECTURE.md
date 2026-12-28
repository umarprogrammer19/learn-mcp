# Step 18 Architecture

This document defines the module boundaries, trust boundaries, data flows, and enforced architectural invariants for `learn-mcp-step-18`.

## 1. System Components & Boundaries

| Layer | Modules | Responsibility | Boundary Rule |
| --- | --- | --- | --- |
| Worker entrypoint & HTTP routing | `src/index.ts`, `src/oauth-pages.ts`, `src/relay-nonce.ts`, `src/migrate.ts` | Routes `/mcp`, `/login`, `/consent`, `/accept-invitation`, `/schema-migration`, and `/internal/production/relay-nonce`; dispatches Queue batches | Only `src/index.ts` exports the Worker `fetch`/`queue` handler, `UserState` DO, and `GenerateSalesReportWorkflow` |
| Auth & CIMD / KDF | `src/auth.ts`, `src/cimd-client.ts`, `src/password-kdf.ts` | Better Auth + OAuth 2.1/PKCE + CIMD + organization plugin on Cloudflare D1 | Auth state lives in D1 only; business data never lives in D1 |
| Security & authorization | `src/security.ts`, `src/tenant.ts`, `src/audit.ts` | Per-tool OAuth scope enforcement, verified D1 membership/role resolution, sealed `requestState` & confirmation tokens, secret redaction, audit logging | Tool inputs never supply `orgId` or `userId`; tenant identity comes strictly from verified JWT + D1 lookup |
| MCP server & primitives | `src/server.ts`, `src/skills.ts`, `src/tasks.ts`, `src/widgets.ts` | Registers MCP tools, Skills resources, `events://recent`, MCP App widget `ui://` resources, and MCP Tasks handlers | Never imports `pg` directly; delegates DB transactions to `src/db.ts` |
| Domain & query modules | `src/sales-queries.ts`, `src/company.ts`, `src/retrieval.ts`, `src/embeddings.ts` | Parameterized SQL business logic, company settings/playbooks, semantic search (`bge-m3` + pgvector) | Operates on injected `SqlQueryExecutor` or `runForOrg`; never creates raw `pg` clients |
| Durable Object state | `src/user-state.ts` | Per-user SQLite-backed `UserState` DO for draft orders, rate limits, event subscriptions, pending events, and cleanup alarms | `env.USER_STATE.idFromName` is called only in `src/user-state.ts` |
| Async processing | `src/imports.ts`, `src/events.ts`, `src/workflows/sales-report.ts` | Bulk CSV order imports (`ORDER_IMPORTS_QUEUE`), transactional outbox & event delivery (`EVENTS_QUEUE`), durable report Workflows (`SALES_REPORT_WORKFLOW`) | Consumers re-verify active tenant membership/role before consequential writes |
| Observability | `src/observability.ts` | W3C `traceparent` parsing, `requestId`/`cfRay` correlation, redacted structured JSON logs (`emitStructuredLog`), `withSpan` log records | No OpenTelemetry SDK dependency; secrets/PII scrubbed via `sanitizeAuditMetadata` and `redactSecrets` |
| MCP App widgets | `widgets/` | React UI bundles compiled into self-contained HTML by `scripts/build-widgets.mjs` | Zero imports from `src/`, `pg`, `cloudflare:workers`, or `@better-auth/*` |

## 2. MCP Request, Authentication & Tool Execution Flow

1. **HTTP ingress (`src/index.ts`):** `fetch` routes `/mcp` through `createProtectedMcpHandler` (`@better-auth/mcp` `requireMcpAuth`).
2. **Token validation (`src/index.ts` `toMcpAuthInfo`):** Verifies `sub`, `azp`, exact `iss` (`BETTER_AUTH_URL`), `aud` (`<BETTER_AUTH_URL>/mcp`), and `exp`, and attaches a server-constructed `requestTrace` (`traceparent` + independent UUID `requestId` + optional `cfRay`) onto `authInfo.extra`. On failure, emits `mcp.auth.denied` and returns HTTP `401`.
3. **MCP dispatch (`createMcpHandler`):** Instantiates a per-request `McpServer` via `createServer()` (`src/server.ts`) and dispatches Streamable HTTP `/mcp` requests.
4. **Tool authorization (`src/server.ts` + `src/security.ts`):**
   - `authorizeToolCall` syncs `requestTrace` (for logging only, never for authorization), verifies required OAuth scopes for the tool, and calls `resolveVerifiedTenantContext(env, authInfo)` (`src/tenant.ts`) against D1 (`member` + `organization` + `tenant_routing`).
   - Admin-only tools enforce `tenant.role === "admin"` server-side.
   - Consequential tools (`remove_member`, `clear_draft`, `unsubscribe_from_events`, consequential `update_company_settings`, `approve_report`) require explicit form-mode elicitation or a verified single-use `confirmationToken` sealed with `REQUEST_STATE_SECRET`.
5. **Execution & audit (`src/server.ts` + `src/audit.ts`):** Domain queries execute inside `runForOrg` (`withSpan("neon.forTenant", ...)`), and audited tools emit `mcp.tool.call` structured logs and write `public.audit_logs` rows via `recordAuditLog`.

## 3. Tenant Isolation & Authorization Boundaries

- **No client-supplied tenant IDs:** Tool input schemas never accept `orgId` or `userId` to select a tenant.
- **Verified tenant context:** `resolveVerifiedTenantContext` (`src/tenant.ts`) resolves `orgId`, `userId`, `role`, `tier` (`shared` | `enterprise`), and `databaseBinding` (`HYPERDRIVE` | `HYPERDRIVE_ENTERPRISE`) from D1 on every request.
- **Scoped KV keys:** `tenantKey(ctx, ...)` (`src/tenant.ts`) validates `orgId` and key segments before constructing KV keys; `src/company.ts` uses `tenantKey` exclusively.
- **User + tenant DO isolation:** `getUserStateStub` and `getTenantRateLimitStub` (`src/user-state.ts`) derive DO names from verified `orgId` and `userId`.
- **Re-validation in background jobs:** Queue consumers (`src/imports.ts`, `src/events.ts`), Workflows (`src/workflows/sales-report.ts`), and Tasks (`src/tasks.ts`) re-verify current D1 membership and role before executing consequential actions.

## 4. Database Access & RLS Model

- **Driver isolation:** Only `src/db.ts` imports `pg` (`Client`). No tool handler, resource, or widget may import `pg`.
- **Single transaction entry point:** `forTenant(env, ctx, fn)` (`src/db.ts`) selects `HYPERDRIVE` (shared) or `HYPERDRIVE_ENTERPRISE` (dedicated enterprise) based on `ctx.databaseBinding`, opens a `BEGIN` transaction, executes `SELECT set_config('app.tenant_id', $1, true)` with `ctx.orgId`, runs `fn`, and commits or rolls back before closing.
- **Postgres RLS:** Business tables (`orders`, `order_items`, `customers`, `products`, `imports`, `import_row_results`, `sales_reports`, `company_settings`, `company_playbooks`, `policy_passages`, `event_outbox`, `audit_logs`) enforce `ENABLE` and `FORCE ROW LEVEL SECURITY` for the `mcp_connector` role using `current_setting('app.tenant_id', true)`.
- **Schema inspection exception:** `describeSchema` (`src/db.ts`) runs read-only `information_schema` inspection without `set_config` for the `describe_schema` tool.

## 5. Durable Objects & Per-User State

- `UserState` (`src/user-state.ts`) uses SQLite-backed Durable Object storage (`ctx.storage.sql`) for:
  - Order drafts (`draft_items`, `draft_meta`) with idle cleanup alarms (`alarm()`).
  - Atomic rolling-window rate limits (`rate_limits`).
  - MCP Events subscriptions (`event_subscriptions`), delivery deduplication (`event_deliveries`), and pending poll queue (`pending_events`).
  - Single-use confirmation token replay protection (`used_confirmations`).

## 6. Queues, Events & Workflows

- **Order imports (`ORDER_IMPORTS_QUEUE` -> `src/imports.ts`):** `bulk_import_orders` validates CSV bounds, creates an `imports` row, and enqueues batches. Consumers re-check admin membership/role, insert valid orders, record per-row errors, and route exhausted failures to `ORDER_IMPORTS_DLQ`.
- **Transactional outbox & Events (`EVENTS_QUEUE` -> `src/events.ts`):** `create_order` inserts `order.created` and `sales.threshold_reached` outbox rows inside the same Postgres transaction, then enqueues delivery messages. Consumers deliver via webhook (HMAC-SHA256 signed, SSRF-validated) or per-user DO poll queue with deduplication and DLQ fallback (`EVENTS_DLQ`).
- **Sales report Workflows (`SALES_REPORT_WORKFLOW` -> `src/workflows/sales-report.ts`):** `start_sales_report` and `generate_sales_report` trigger a durable Cloudflare Workflow (`aggregate` -> `waitForEvent("report-approval")` -> `publish`).

## 7. Skills, Tasks, Resources & Widgets

- **Skills (`src/skills.ts`):** Exposes `skill://company-playbook/SKILL.md` (tenant-specific) and `skill://sales-reporting/SKILL.md` (shared) via MCP `resources/list` and `resources/read`.
- **Tasks (`src/tasks.ts`):** Implements protocol `2026-07-28` MCP Tasks (`tasks/get`, `tasks/update`, `tasks/cancel`) backed by `SALES_REPORT_WORKFLOW` when negotiated, falling back to `resultType: "complete"` with `get_report_status` guidance otherwise.
- **Resources & Widgets (`src/widgets.ts`, `widgets/`):** Registers `events://recent` and 4 self-contained React MCP App widgets (`ui://sales-chart`, `ui://order-form`, `ui://import-status`, `ui://approval-card`) built into `dist/widgets/`.

## 8. Security Controls & Observability

- **Security controls (`SECURITY.md`):** Issuer/audience/expiry JWT enforcement, per-tool OAuth scopes, D1 RBAC, sealed `requestState` & single-use confirmation tokens, strict Zod `.strict()` input schemas, untrusted-data framing against prompt injection, atomic DO rate limiting, SSRF/webhook checks, and Postgres `audit_logs`.
- **Observability (`OBSERVABILITY.md`):** Workers Logs & Tracing enabled in `cloudflare.config.ts` (`redactQueryString: true`); `src/observability.ts` propagates `traceparent` and independent `requestId` across HTTP -> `createServer` -> `withSpan` / `emitStructuredLog`, scrubbing secrets and PII before logging.

## 9. External Services & Deployment Architecture

- **Cloudflare Workers (`cloudflare.config.ts`):** Hosts `learn-mcp-step-18` (and `learn-mcp-step-18-staging` once Phase 3 modes are configured) with D1 (`DB`), KV (`KV`), Workers AI (`AI`), Durable Objects (`USER_STATE`), Queues (`ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE` + DLQs), Workflows (`SALES_REPORT_WORKFLOW`), and pooled Neon TLS database URLs (`SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`) or Hyperdrive.
- **Neon Postgres:** Isolated shared and enterprise branches (see `plan.md` for Free-tier branch strategy).
- **Render CIMD / KDF Relay:** `step-04-cimd-node-relay.onrender.com` (`/v1/step-18/fetch`, `/v1/step-18/kdf`) with HMAC-signed requests and nonce replay checks (`/internal/production/relay-nonce`).

## 10. Enforced Architectural Rules (`scripts/check-architecture.sh`)

`scripts/check-architecture.sh` enforces these structural rules in CI on every push:

1. **No cross-step imports:** Source, widget, script, and test files must never import or reference another step folder (`../step-*` or `step-NN-*` imports).
2. **Database driver boundary:** Only `src/db.ts` may import `pg`.
3. **Tenant transaction boundary:** Only `src/db.ts` may call `set_config` for `app.tenant_id`.
4. **Durable Object naming boundary:** Only `src/user-state.ts` may call `idFromName`.
5. **Widget isolation:** `widgets/` must never import from `src/`, `pg`, `cloudflare:workers`, or `@better-auth/*`.
6. **Tool input schema boundary:** Tool input schemas must not declare `orgId` or `userId` fields.
7. **Required documentation & config invariants:** `ARCHITECTURE.md`, `OBSERVABILITY.md`, `SECURITY.md`, and `scripts/check-architecture.sh` must exist, and `src/`, `widgets/`, `test/`, and `scripts/` must be present.
