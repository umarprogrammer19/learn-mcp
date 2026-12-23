Live server: https://learn-mcp-step-13.fde-hackathon-second.workers.dev/mcp

# Step 13: Cloudflare Workflows — Deployment & Verification Notes

## 1. Deployment Summary

- **Worker Name:** `learn-mcp-step-13`
- **Cloudflare Profile / Account:** `second-account` (`6756c5b25a251022acc2861304791ff5`, `fde-hackathon-second.workers.dev`, Cloudflare Free plan)
- **MCP Endpoint:** `https://learn-mcp-step-13.fde-hackathon-second.workers.dev/mcp`
- **Active Deployment ID:** `b48a8b0f-1925-4fd7-ae05-0982c896208f` (100% traffic)
- **Active Version ID:** `9880c57e-c93c-4b4f-9071-500164eb1d5f` (triggered by secret configuration; supersedes initial upload version `0c4597e4-bb3b-489e-8df7-2cf784ecd84b`)
- **Compatibility Date:** `2026-12-17`

---

## 2. Cloudflare & Neon Resource Identifiers

### Cloudflare (`second-account`)

| Resource | Binding / Name | Identifier |
| --- | --- | --- |
| Workflow | `SALES_REPORT_WORKFLOW` / `generate-sales-report` (`GenerateSalesReportWorkflow`) | `a857afc2-c97a-4cf0-b038-119723dcdbed` |
| Durable Object | `USER_STATE` / `UserState` (SQLite-backed) | Bound to `learn-mcp-step-13` |
| D1 Auth Database | `DB` / `learn-mcp-step-13-auth` | `6d49e535-ef4c-4be0-ac8c-687ad0b1ebf2` |
| KV Namespace | `KV` | `af6ba32a06dd48ce9bb1f1a9908e446a` |
| Main Queue | `ORDER_IMPORTS_QUEUE` / `learn-mcp-step-13-order-imports` | `28f1a0e11d8d44b6b65d7b252daa90f4` |
| Dead Letter Queue | `learn-mcp-step-13-order-imports-dlq` | `64ab565fad844cf5ab3054e4465156d1` |
| Render Relay | `CIMD_RELAY_URL` / `PASSWORD_KDF_URL` | `step-04-cimd-node-relay` (`/v1/step-13/fetch`, `/v1/step-13/kdf`) |

### Neon (`jolly-wind-59582502`, Free Plan)

- **Shared Tenant (Axora):** branch `step-13` (`br-billowing-cake-bdnuc3z5`), routed via `SHARED_DATABASE_URL` Worker secret (direct pooled TLS).
- **Enterprise Tenant (Stockroom Enterprise):** branch `step-13-enterprise` (`br-dawn-pine-bd76mgsg`), routed via `ENTERPRISE_DATABASE_URL` Worker secret (direct pooled TLS).
- **Migrations Applied:** `001_staging_flat_sales.sql` through `013_sales_reports.sql` verified on both branches (`13 / 13`).

---

## 3. Workflow Implementation & Phase 4 Hardening

- **Migration `013_sales_reports.sql`:** `public.reports` table with `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, `mcp_connector` least-privilege grants (`SELECT`, `INSERT`, `UPDATE`), and `REVOKE TRUNCATE`.
- **Workflow (`src/workflows/sales-report.ts`):** `GenerateSalesReportWorkflow` implements:
  - Idempotent `init-report-record` step.
  - Paginated `load-and-summarize-sales` step with composite keyset pagination `(o.order_id, oi.line_no)`, `REPORT_PAGE_SIZE = 100`, `seenOrderIds` deduplication across page boundaries, and exponential-backoff retries (`retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }`).
  - `step.waitForEvent` (`report-approval`, 48-hour timeout).
  - Pre-publish `verify-authority-and-publish` re-checking D1 starter membership and approver `admin` role.
  - Conditional cleanup in `startSalesReport` if `SALES_REPORT_WORKFLOW.create()` fails without overwriting an already-advanced state.
- **MCP Tools (`src/server.ts`):** `start_sales_report` (rate-limited write), `get_report_status` (`readOnlyHint: true`), `approve_report` (admin-only, rate-limited write).

---

## 4. Automated Test Results

Run inside `step-13-cloudflare-workflows/`:

| Check | Result | Details |
| --- | --- | --- |
| `npm run typecheck` | PASS | `cf workers types && tsc && tsc -p widgets/tsconfig.json` |
| `npm run build` | PASS | 3 MCP App widgets + Worker bundle |
| `npm test` | PASS | **14 test files, 102 / 102 tests passed** (Vitest + `@cloudflare/vitest-plugin`) |
| `git diff --check` | PASS | No whitespace or conflict issues |

---

## 5. Live Verification Results (Axora Shared & Stockroom Enterprise)

Verified against `https://learn-mcp-step-13.fde-hackathon-second.workers.dev`:

- **Smoke Endpoints:** `GET /.well-known/oauth-protected-resource` → HTTP `200`; unauthenticated `POST /mcp` → HTTP `401`.
- **Admin Provisioning (`scripts/provision-admins.mjs`):**
  - Axora Shared admin (`umarofficial0121@gmail.com`) and Stockroom Enterprise admin (`enterprise@axora.com`) provisioned in Step 13 D1 via Render `/v1/step-13/kdf/hash`.
- **Two-Tenant Live Suite (`scripts/verify-live.mjs`):** PASS for both **Axora (Shared)** and **Stockroom Enterprise (Enterprise)**:
  - OAuth PKCE + MCP initialization.
  - Direct Neon TLS routing for both tenants.
  - Queue `bulk_import_orders` / `get_import_status` + cross-tenant isolation.
  - Workflow `start_sales_report` → `get_report_status` (`awaiting_approval`) → cross-tenant `get_report_status` & `approve_report` rejection → authorized `approve_report` → `published` + duplicate approval rejection.
- **Cloudflare Workflows Execution Evidence:**
  - `cf workflows list`: `complete: 2`, `errored: 0`, `terminated: 0`, `running: 0`.
  - `cf workflows instances list --workflow-name generate-sales-report`:
    - `d0abb96e-6fd3-4b37-a695-01e7e773fa90` — `complete` (`2026-12-20T14:24:41Z` → `14:25:40Z`)
    - `5134512d-71e2-4d05-816a-9e1b9b64090e` — `complete` (`2026-12-20T14:25:04Z` → `14:25:51Z`)

---

## 6. Known Audit Limitations

- **Local direct Neon read-only check:** During the post-verification read-only audit, direct `pg` connections from the local machine to Neon port `5432` timed out (`ETIMEDOUT`), whereas Cloudflare Worker-side Neon connectivity passed for both tenants during `verify-live.mjs`.
- **Non-admin approval & 48-hour timeout:** Non-admin (`member`) `approve_report` rejection and the 48-hour approval timeout (`timed_out`) are verified through automated Vitest tests in `test/workflows.test.ts` (live D1 only provisions the two admin accounts, and 48-hour wall-clock expiry was not waited out live).

---

## 7. Claude & ChatGPT Manual Testing Screenshots

Manual MCP client testing screenshots are present in `step-13-cloudflare-workflows/`:

- **Claude:**
  - `claude.png` (534 x 929 PNG)
  - `claude1.png` (643 x 929 PNG)
  - `claude-perm.png` (1587 x 616 PNG)
  - `claude-plugin.png` (1307 x 274 PNG)
- **ChatGPT:**
  - `chatgpt.png` (1625 x 966 PNG)

## Reflection

- **What I learned:** How Cloudflare Workflows (`GenerateSalesReportWorkflow`) run durable multi-step sales aggregation with keyset pagination, pause cleanly at `step.waitForEvent("report-approval")`, and enforce pre-publish D1 membership and `admin` role checks before writing a published report.
- **What was hard, and how I got past it:** Handling Neon direct `ETIMEDOUT` timeouts from the local shell during post-verification checks while confirming Worker-side Neon connectivity, `mcp_connector` RLS, and full Workflow lifecycle execution (`complete: 2`) through `verify-live.mjs` and `cf workflows`.
- **What I will learn next on my own:** Exposing the Step 13 Workflow through the standard MCP Tasks extension (`io.modelcontextprotocol/tasks`) with `input_required` elicitation and `tasks/update` in Step 14.
