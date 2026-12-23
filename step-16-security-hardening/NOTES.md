Live server: https://learn-mcp-step-16.fde-hackathon-second.workers.dev/mcp

## Deployment & Resources

- **Worker:** `learn-mcp-step-16` (Cloudflare profile `second-account`)
- **Live MCP URL:** `https://learn-mcp-step-16.fde-hackathon-second.workers.dev/mcp`
- **Deployed Version ID:** `64b900bd-7469-46ad-baa1-94659e124e1b`
- **D1 Database:** `learn-mcp-step-16-auth` (`9abc0b3f-4424-467e-93c7-3405ee393125`)
- **KV Namespace:** `9b9b07dc86d742f9bd4f8370bbea3c2e`
- **Durable Object:** `UserState` (SQLite-backed)
- **Workflow:** `learn-mcp-step-16-sales-report` (`GenerateSalesReportWorkflow`)
- **Queues:** `learn-mcp-step-16-order-imports` (+ `learn-mcp-step-16-order-imports-dlq`), `learn-mcp-step-16-events` (+ `learn-mcp-step-16-events-dlq`)
- **Neon Branches (project `lucky-hill-53079127`):**
  - Shared (`Axora`): `step-16` (`br-holy-surf-bnzhikv8`)
  - Enterprise (`Stockroom Enterprise`): `step-16-enterprise` (`br-still-hat-bn102acx`)
- **Render Relay:** `https://step-04-cimd-node-relay.onrender.com/v1/step-16/*` (CIMD fetch & password KDF)
- **Migration Status:** `db/migrations/015_audit_log.sql` applied on both `step-16` and `step-16-enterprise`.

## Security Hardening Summary (Phases 1–6)

- **Threat model:** documented in `SECURITY.md` covering trust boundaries, attacker profiles, ranked risks, SDK API verification, secret rotation, rate-limit policy, and audit log RLS.
- **Token & scope enforcement (`src/index.ts`, `src/security.ts`):** `requireMcpAuth` + defense-in-depth `iss`, `aud`, `exp`, `sub`, and `azp` checks (`401 invalid_token`), paired with per-tool `requireScopes` (`403 insufficient_scope`) and live D1 membership/role checks (`403`) across all 32 tools. No user Bearer token passthrough to Neon, Render, Queues, Workflows, or webhooks.
- **Confirmation & sealed `requestState` (`src/security.ts`, `src/server.ts`):** `createRequestStateCodec` (`REQUEST_STATE_SECRET`, 5-minute TTL) + single-use `jti` replay protection in `UserState` DO (`consumed_confirmations`) protecting `remove_member`, `clear_draft`, `unsubscribe_from_events`, `update_company_settings`, and `approve_report` (form elicitation + signed two-call `confirmationToken` fallback).
- **Input validation, runtime authority & prompt-injection defense (`src/sales-queries.ts`, `src/company.ts`, `src/retrieval.ts`, `src/events.ts`, `src/imports.ts`, `src/workflows/sales-report.ts`):** strict Zod bounds, calendar-date checks, `[UNTRUSTED DATA NOTICE]` framing on outsider-written outputs, markdown/fence neutralization in playbooks, and live D1 membership/role re-verification before background Queue/Workflow/Tasks mutations.
- **Secrets hygiene, rate limits & audit logging (`src/audit.ts`, `src/user-state.ts`, `db/migrations/015_audit_log.sql`):** `redactSecrets` / `sanitizeAuditMetadata`, atomic DO rolling-window rate limits (`write`, `report`, `import`, `search`, `events_read`), and forced-RLS `public.audit_logs` with fail-closed consequential auditing and `audit_id` deduplication.

## Verification Results

### Local Verification
- `npm run typecheck`: passed (0 errors)
- `npm run build`: passed (4 MCP App widget bundles + Worker SSR bundle)
- `npm test`: **20/20 test files passed, 139/139 tests passed** (0 failed, 0 skipped)
- `git diff --check`: passed (0 issues)

### Live Verification (`scripts/verify-live.mjs`)
- **31/31 `[PASS]` checks** completed against `https://learn-mcp-step-16.fde-hackathon-second.workers.dev/mcp` for **Axora** (`umarofficial0121@gmail.com`) and **Stockroom Enterprise** (`enterprise@axora.com`):
  - Unauthenticated `/mcp` `401` + `WWW-Authenticate` metadata
  - OAuth PKCE + MCP connect (Tasks capability advertised) for both tenants
  - Baseline tools, 4 MCP App widgets, and Skills verified for both tenants
  - Queue `bulk_import_orders` / `get_import_status` + cross-tenant isolation
  - Fallback Workflow `start_sales_report` / `get_report_status` / `approve_report` (two-call `confirmationToken` + duplicate rejection + cross-tenant isolation)
  - MCP Tasks (`generate_sales_report` flat `CreateTaskResult`, `tasks/get`, `tasks/update`, `tasks/cancel`, non-Tasks fallback `resultType: "complete"`, cross-tenant isolation)
  - MCP Events (`io.modelcontextprotocol/events`, `subscribe_to_events`, `list_recent_events`)
  - Step 16 security checks (tampered `confirmationToken` rejected, invalid calendar date `2026-02-31` rejected, `[UNTRUSTED DATA NOTICE]` present, `webhookSecret` never exposed, `update_company_settings` `confirmationToken` + replay rejection + fail-closed `audit_logs` path)

### Runtime RLS Verification
- **Status:** **PASS** for runtime RLS **read isolation** (`SELECT` / `USING`) on both Neon branches (`mcp_connector` role, rolled-back transactions).
- **Axora (`step-16`):**
  - `current_user`: `mcp_connector`
  - Own-tenant rows visible (`6734d548-1ba1-4abd-9ee6-4875f2e925db`): `27`
  - Leaked other-org rows: `0`
  - Axora rows visible under Enterprise tenant context (`b35d58ac-254f-488c-934d-a37b9eb2a7dd`): `0`
  - Unset tenant rows visible (`''`): `0`
  - Transaction rolled back cleanly.
- **Stockroom Enterprise (`step-16-enterprise`):**
  - `current_user`: `mcp_connector`
  - Own-tenant rows visible (`b35d58ac-254f-488c-934d-a37b9eb2a7dd`): `25`
  - Leaked other-org rows: `0`
  - Enterprise rows visible under Axora tenant context (`6734d548-1ba1-4abd-9ee6-4875f2e925db`): `0`
  - Unset tenant rows visible (`''`): `0`
  - Transaction rolled back cleanly.
- **Limitation / Scope Qualification:** These live checks verify `SELECT` isolation / RLS `USING` behavior only. Cross-tenant `INSERT` rejection / RLS `WITH CHECK` has not yet been independently verified against the live Neon branches (beyond the `tenant_isolation` policy inspection and local `test/security-secrets-ratelimit-audit.test.ts` checks), so complete live write-isolation verification is not claimed.

## Client Testing & Screenshots

- **Claude (`claude.png`, `claude1.png`):**
  - Connected to `16-security` (`https://learn-mcp-step-16.fde-hackathon-second.workers.dev/mcp`), discovered tools, rendered the Orders Table widget via `list_orders` (10 orders), and read `list_recent_events` (`order.created`).
  - `get_company_settings` and `update_company_settings` (`salesThreshold` `10000 -> 10001`) executed (`claude1.png` records that the update completed directly on that client turn without presenting a separate confirmation prompt).
- **ChatGPT (`chatgpt.png`, `chatgpt1.png`):**
  - Connected to `16-security`, discovered tools (`list_orders`, `list_recent_events`, `subscribe_to_events`, `update_company_settings`, `get_company_settings`, `list_event_subscriptions`, `poll_events`, `remove_member`, `approve_report`, `clear_draft`), rendered the Orders Table widget via `list_orders` (10 orders for `6734d548-1ba1-4abd-9ee6-4875f2e925db`), and paused at the approval/confirmation gate for `update_company_settings` (`Awaiting your approval`, not committed).

## Hours

Not recorded

## Reflection

- **What I learned:** Combining OAuth scopes (`requireScopes`) with live D1 membership/role checks, sealed `requestState` (`createRequestStateCodec`), atomic Durable Object rate limits, and forced-RLS `audit_logs` gives defense-in-depth across every trust boundary without relying on client-supplied identity or confirmation claims.
- **What was hard and how I got past it:** Aligning `verify-live.mjs` with the new `approve_report` confirmation gate and diagnosing local TCP `:5432` timeouts to Neon (`ETIMEDOUT`) required updating the verifier for two-call `confirmationToken` flows and using Neon Console SQL Editor for branch-level verification.
- **What I will learn next on my own:** End-to-end automated testing and observability (traces, structured logs, and MCP evals) in Step 17.
