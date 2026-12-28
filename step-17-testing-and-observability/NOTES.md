Live server: https://learn-mcp-step-17.fde-hackathon-second.workers.dev/mcp

# Step 17 notes: Testing, Evals and Observability

Route: Self-paced learning documentation, hands-on implementation, AI-assisted development, testing, and live deployment.
Hours: in class 0 hours · at home 5 hours · total 5 hours

## Deployment & Cloud Resources

- **Worker:** `learn-mcp-step-17` (Cloudflare profile `second-account`)
- **Live MCP URL:** `https://learn-mcp-step-17.fde-hackathon-second.workers.dev/mcp`
- **Deployed Version ID:** `2daa8e53-90d4-4150-a2c8-056932b9e9b5`
- **D1 Database:** `learn-mcp-step-17-auth` (`55b397bb-8d9f-4e3e-9636-e409b545cf2c`)
- **KV Namespace:** `learn-mcp-step-17-kv` (`9fda5b845f4b412cb58d61a4bf2dd172`)
- **Durable Object:** `UserState` (SQLite-backed)
- **Workflow:** `learn-mcp-step-17-sales-report` (`GenerateSalesReportWorkflow`)
- **Queues & DLQs:**
  - `learn-mcp-step-17-order-imports` (`f589b76cc40c48c4b15c08442f788ee8`)
  - `learn-mcp-step-17-order-imports-dlq` (`9a2cabd658474b2fa64eec9ddf455cb5`)
  - `learn-mcp-step-17-events` (`3b1283a803444326ba559b3fbe30593a`)
  - `learn-mcp-step-17-events-dlq` (`55ca80a4a26e4df5addcc0d8d1ca5234`)
- **Production Secrets Configured (names only, no values):**
  - `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `MIGRATION_SECRET`, `CIMD_RELAY_HMAC_SECRET`, `RELAY_NONCE_STORE_SECRET`, `PASSWORD_KDF_HMAC_SECRET`, `SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`
- **Neon Branches (project `lucky-hill-53079127`, pooled `-pooler.` TLS endpoints, no credentials recorded):**
  - Shared (`Axora`): `step-17` (`br-rough-queen-bnmnijh3`, parent `step-16` / `br-holy-surf-bnzhikv8`)
  - Enterprise (`Stockroom Enterprise`): `step-17-enterprise` (`br-fragrant-hat-bnz17yct`, parent `step-16-enterprise` / `br-still-hat-bn102acx`)
- **Initial deployment fix:** `SHARED_DATABASE_URL` and `ENTERPRISE_DATABASE_URL` were initially uploaded with direct (non-pooler) Neon hostnames, causing `neon.forTenant` to reject them in 0 ms (`src/db.ts` enforces `-pooler.` endpoints). Both secrets were updated to their `--pooled` Neon endpoints before running the passing live suite.

## Render Relay Verification

- **Service:** `step-04-cimd-node-relay` (`srv-dcdquni9lscs73fs71ig`, `https://step-04-cimd-node-relay.onrender.com`)
- **Verified Live Deploy:** `dep-dcm2flbl550s73ccritg` (live at `2026-12-23T20:09:29Z`)
- **Routes Verified:**
  - `/v1/step-17/fetch`: HTTP `415` on empty unauthenticated probe (route active; not `404`)
  - `/v1/step-17/kdf/hash`: HTTP `415` on empty probe; HTTP `200` on signed HMAC diagnostic test (also logged `cimd_relay_request_accepted` on Render)
  - Nonce callback `https://learn-mcp-step-17.fde-hackathon-second.workers.dev/internal/production/relay-nonce`: HTTP `403` without HMAC; succeeded end-to-end during signed KDF call (`200 OK`)

## D1 Migrations & Neon Connectivity Disclosure

- **D1 (`learn-mcp-step-17-auth`):** Applied `migrations/initial.sql`, `migrations/0002_relay_nonces.sql`, and `migrations/0003_tenants.sql` in dependency order (because alphabetical `cf d1 migrations apply` executed `0003_tenants.sql` before `initial.sql`). Verified all 18 auth/OAuth/tenant/nonce tables (`user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, `oauthClient`, `oauthResource`, `oauthClientResource`, `oauthRefreshToken`, `oauthConsent`, `oauthAccessToken`, `oauthClientAssertion`, `relay_nonces`, `tenants`, `d1_migrations`). Provisioned both admin accounts (`Axora` and `Stockroom Enterprise`) via `scripts/provision-admins.mjs` (updated with Step 17 D1 UUID `55b397bb-8d9f-4e3e-9636-e409b545cf2c`).
- **Neon TCP 5432 Limitation (Disclosure):** Direct local TCP 5432 inspection (`npm run db:migrate:all` and direct `pg` queries from the local host) timed out with `ETIMEDOUT`. Direct owner/connector SQL inspection of migration history and Postgres RLS policies on `step-17` and `step-17-enterprise` was therefore **not** run from the local host. Both branches were branched from `step-16` and `step-16-enterprise` (which already carried migrations `001`–`015`, with no new SQL migrations added in Step 17), and deployed Worker pooled database connectivity plus runtime cross-tenant isolation checks passed across both tenants in `scripts/verify-live.mjs` (31/31).

## What I Built & How to Run It

Step 17 builds on Step 16's hardened MCP server with:
- Expanded Workers runtime & MCP integration tests (22 test files, 152 tests), including widget rendering, `events://recent`, Durable Object `alarm()` cleanup/rescheduling, webhook deduplication, and observability tests.
- 30-prompt evaluation dataset and runner (`evals/prompts.json`, `scripts/evals.mjs`, `evals/manual-results.md`).
- Structured JSON logging, W3C `traceparent` HTTP-to-server correlation, independent UUID `requestId` + separate `cfRay`, secret/PII redaction, and Cloudflare Workers Logs & Tracing (`src/observability.ts`, `cloudflare.config.ts`, `OBSERVABILITY.md`).
- Architectural boundaries and CI enforcement (`ARCHITECTURE.md`, `scripts/check-architecture.sh`, `test/architecture.node-test.mjs`, root `.github/workflows/step-17-ci.yml`).

```bash
cd step-17-testing-and-observability
npm run check:architecture
npm run test:arch
npm run typecheck
npm run build
npm test
npm run evals -- --validate-only
node --env-file=.dev.vars scripts/verify-live.mjs
```

## Automated Verification & CI

- **Local suite (last full run before deployment):**
  - `npm run check:architecture`: **7/7 rules passed**
  - `npm run test:arch`: **7/7 tests passed** (`test/architecture.node-test.mjs`)
  - `npm run typecheck`: passed (`cf workers types && tsc && tsc -p widgets/tsconfig.json`)
  - `npm run build`: passed (4 MCP App widget bundles + Worker SSR bundle)
  - `npm test`: **22/22 test files passed, 152/152 tests passed**
  - `npm run evals -- --validate-only`: Stage 1 (30/30) and Stage 2 (30/30) passed
  - `git diff --check`: passed (exit code 0)
- **GitHub Actions CI:** Workflow installed at repository root [`.github/workflows/step-17-ci.yml`](../.github/workflows/step-17-ci.yml) (YAML validated via `yaml.safe_load`; triggers on `push` and `pull_request` for `step-17-testing-and-observability/**` and `.github/workflows/step-17-ci.yml`). **Status: Pending** — has not run on GitHub yet because Step 17 has not been pushed.

## Architecture Check — Deliberate Bad-Import Experiment

Created temporary file `src/__deliberate_bad_import__.ts` containing `import { forTenant } from "../../step-16-security-hardening/src/db";` and ran `bash scripts/check-architecture.sh` (removed immediately afterward and re-verified passing):

```text
[PASS] Required structure (src, widgets, test, scripts, ARCHITECTURE.md, OBSERVABILITY.md, SECURITY.md)
[FAIL] No cross-step imports: /home/umar/Documents/learn-mcp/step-17-testing-and-observability/src/__deliberate_bad_import__.ts:1:import { forTenant } from "../../step-16-security-hardening/src/db";
[PASS] Database driver boundary (only src/db.ts imports pg)
[PASS] Tenant transaction boundary (only src/db.ts calls set_config)
[PASS] Durable Object naming boundary (only src/user-state.ts calls idFromName)
[PASS] Widget isolation (widgets/ free of server, db, and auth imports)
[PASS] Tool input schema boundary (no orgId/userId in tool input schemas)
Architecture check FAILED with 1 violation(s).
EXIT_CODE=1
```

Direct `pg` driver imports outside `src/db.ts` are also enforced by `scripts/check-architecture.sh` and tested in `test/architecture.node-test.mjs` (`fails when pg is imported outside src/db.ts`).

## Live Verification Results (31/31 Passed)

Executed `node --env-file=.dev.vars scripts/verify-live.mjs` against `https://learn-mcp-step-17.fde-hackathon-second.workers.dev/mcp`:

| # | Check | Result |
| --- | --- | --- |
| 1 | Unauthenticated `/mcp` returned `401` (`WWW-Authenticate: Bearer resource_metadata=...`) | PASS |
| 2 | OAuth PKCE + MCP connect (`Axora`, `umarofficial0121@gmail.com`) | PASS |
| 3 | OAuth PKCE + MCP connect (`Stockroom Enterprise`, `enterprise@axora.com`) | PASS |
| 4 | `Axora`: baseline tools, 4 widgets + Skills | PASS |
| 5 | `Stockroom Enterprise`: baseline tools, 4 widgets + Skills | PASS |
| 6 | `Axora`: Queue `bulk_import_orders`/`get_import_status` (`importId=ca9364d5-2526-47fa-834f-032afe40bb9d`, `done=2`, `failed=1`) | PASS |
| 7 | `Stockroom Enterprise`: Queue `bulk_import_orders`/`get_import_status` (`importId=17367825-418f-4117-91d3-74b5de0d175b`, `done=2`, `failed=1`) | PASS |
| 8 | Cross-tenant `get_import_status` isolation | PASS |
| 9 | `Axora`: fallback Workflow reached `awaiting_approval` (`runId=8356f98a-6af2-4983-aac5-aa676a8ea408`) | PASS |
| 10 | `Stockroom Enterprise`: fallback Workflow reached `awaiting_approval` (`runId=2aae34db-cc93-4ea6-94f7-cd3c622cbbd7`) | PASS |
| 11 | Cross-tenant `get_report_status` & `approve_report` isolation | PASS |
| 12 | `Axora`: fallback Workflow approved & published (`runId=8356f98a-6af2-4983-aac5-aa676a8ea408`, `totalOrders=48`) + duplicate rejected | PASS |
| 13 | `Stockroom Enterprise`: fallback Workflow approved & published (`runId=2aae34db-cc93-4ea6-94f7-cd3c622cbbd7`, `totalOrders=47`) + duplicate rejected | PASS |
| 14 | Tasks extension advertised by both tenants | PASS |
| 15 | `Axora`: `generate_sales_report` (Tasks negotiated) flat `CreateTaskResult` (`taskId=904f91d2-645d-4a58-aaa5-50b3a1f58044`, `pollIntervalMs=2000`) | PASS |
| 16 | `Stockroom Enterprise`: `generate_sales_report` (Tasks negotiated) flat `CreateTaskResult` (`taskId=2c397da9-b27f-4e7e-8b4f-fcccc240f8cc`, `pollIntervalMs=2000`) | PASS |
| 17 | `Axora`: `tasks/get` progress -> `input_required` (`taskId=904f91d2-645d-4a58-aaa5-50b3a1f58044`) | PASS |
| 18 | `Stockroom Enterprise`: `tasks/get` progress -> `input_required` (`taskId=2c397da9-b27f-4e7e-8b4f-fcccc240f8cc`) | PASS |
| 19 | Cross-tenant Tasks `get`/`update`/`cancel` isolation | PASS |
| 20 | `Axora`: `tasks/update` confirmation accepted, task resumed (`status=working`) | PASS |
| 21 | `Stockroom Enterprise`: `tasks/update` confirmation accepted, task resumed (`status=working`) | PASS |
| 22 | `Axora`: `tasks/cancel` authorised + `tasks/get` reports `cancelled` (`taskId=904f91d2-645d-4a58-aaa5-50b3a1f58044`) | PASS |
| 23 | `Stockroom Enterprise`: `tasks/cancel` authorised + `tasks/get` reports `cancelled` (`taskId=2c397da9-b27f-4e7e-8b4f-fcccc240f8cc`) | PASS |
| 24 | `Axora`: `tasks/get` reported progress -> `completed` (`totalOrders=48`) | PASS |
| 25 | `Stockroom Enterprise`: `tasks/get` reported progress -> `completed` (`totalOrders=47`) | PASS |
| 26 | `Axora`: `generate_sales_report` (Tasks NOT negotiated) returned `resultType=complete` (`runId=97b63d1e-e2b7-444e-92e4-3421c27860c7`) | PASS |
| 27 | `Stockroom Enterprise`: `generate_sales_report` (Tasks NOT negotiated) returned `resultType=complete` (`runId=ad83fbc9-f2cf-4325-a201-8bd3a2e2e5ef`) | PASS |
| 28 | `Axora`: `io.modelcontextprotocol/events` + `subscribe_to_events` + `list_recent_events` | PASS |
| 29 | `Stockroom Enterprise`: `io.modelcontextprotocol/events` + `subscribe_to_events` + `list_recent_events` | PASS |
| 30 | `Axora`: Step 16 confirmation, replay, input bounds, untrusted-data framing & audit path | PASS |
| 31 | `Stockroom Enterprise`: Step 16 confirmation, replay, input bounds, untrusted-data framing & audit path | PASS |

## Observability Evidence & Limitations

- Live Cloudflare telemetry verified with `npx cf --profile second-account o11y telemetry query --query-id step-17-live-logs --view events` (`status: "COMPLETED"`):
  - Sample `mcp.tool.call` event recorded `traceId: "63c8b556e16e0043c2876c3aa1e574b2"`, `spanId: "a7d9988b1d52575b"`, independent UUID `requestId: "3832dbee-5a96-435a-a9f6-727c3986b7de"`, separate `cfRay: "a6ea19576b8f3485"`, `orgId: "b35d58ac-254f-488c-934d-a37b9eb2a7dd"`, `userId: "ddff49e9-ccd-4771-ac75-c8d63b3245a9"`, `tool: "update_company_settings"`, `outcome: "denied"`, `attrs: { "reason": "confirmation_rejected" }`, `durationMs: 273` (zero secrets or raw payloads logged).
  - Diagnostic `neon.forTenant` `span.end` error event also pinpointed the initial non-pooled Neon URL failure in 0 ms.
- **Disclosed limitations (see [`OBSERVABILITY.md`](OBSERVABILITY.md)):**
  - `withSpan` emits structured `span.end` JSON log records rather than custom OpenTelemetry SDK spans (platform HTTP/binding traces come from Cloudflare Workers Tracing).
  - `EVENTS_QUEUE` consumers, `ORDER_IMPORTS_QUEUE` consumers, and `SALES_REPORT_WORKFLOW` executions currently create independent trace contexts and do not inherit the originating MCP HTTP `traceId`, `requestId`, or `cfRay`.

## Model Evaluation Results

- **Stage 1 (Dataset schema validation):** **PASS** (30/30 prompts in [`evals/prompts.json`](evals/prompts.json))
- **Stage 2 (Deterministic tool/argument/widget checks):** **PASS** (30/30; recorded in [`evals/latest-results.json`](evals/latest-results.json) and [`evals/latest-summary.md`](evals/latest-summary.md))
- **Stage 3 (Automated Claude API eval):** **SKIPPED** — `ANTHROPIC_API_KEY` is not set locally.
- **Stage 4 (Manual Claude & ChatGPT 30-prompt pass):** First Attempt recorded in [`evals/manual-results.md`](evals/manual-results.md) (**Claude:** 25 PASS, 4 FAIL, 1 Blocked / Needs verification; **ChatGPT:** 25 PASS, 3 FAIL, 2 Needs verification); both **Final** columns remain `Pending`.

## Client Verification & Evidence

### Screenshots

- One Claude MCP integration screenshot saved: [`claude.png`](claude.png)
- One ChatGPT MCP integration screenshot saved: [`chatgpt.png`](chatgpt.png)
- Additional evidence screenshots (passing GitHub Actions CI, eval results, tool-call trace): **Pending**

### Conversation Share Links

These links provide access to the respective client testing conversations (they do not independently verify all 30 evaluations):

- **ChatGPT:** https://chatgpt.com/share/6b32794f-3ae0-83ec-aadd-c99aadf1a611
- **Claude:** https://claude.ai/share/d9bb2e0d-5a8f-45bb-8841-71fb4b5284fd

## Reflection

- What I learned: Enforcing architectural boundaries with `ARCHITECTURE.md` and `scripts/check-architecture.sh`, testing in the Workers runtime with Vitest, and correlating HTTP `traceparent` with structured, redacted logs made failures like the non-pooled Neon URL easy to diagnose live.
- What was hard, and how I got past it: Tracing down why `provision-admins.mjs` hit `401` (stale exported shell vars overriding `.dev.vars`) and why `get_company_settings` failed in 0 ms (`src/db.ts` requiring `-pooler.` Neon URLs), plus moving the CI workflow to the repo root `.github/workflows/step-17-ci.yml` so GitHub Actions discovers it.
- What I will learn next on my own: Propagating W3C trace context across Cloudflare Queues/Workflows and running automated model evals whenever tool descriptions change.
