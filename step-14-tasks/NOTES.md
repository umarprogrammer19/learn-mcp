https://learn-mcp-step-14.fde-hackathon-second.workers.dev/mcp

# Step 14 Notes: Long-Running Work with Tasks

Route: FDE Hackathon
Hours: in class 0 · at home 15 · total 15 (approx.)

## Deployment Summary

- **Worker:** `learn-mcp-step-14`
- **Cloudflare Profile:** `second-account`
- **Worker URL:** `https://learn-mcp-step-14.fde-hackathon-second.workers.dev`
- **Live MCP Endpoint:** `https://learn-mcp-step-14.fde-hackathon-second.workers.dev/mcp`
- **Current Version ID:** `ef08f07a-6604-4a0a-87ac-1bf9da681729` (deployed `2026-12-23T09:50:57Z`, superseding `7d9a805a-1417-406b-92f8-6482846599d2`)
- **Compatibility Date:** `2026-12-21`
- **Bindings (from `cloudflare.config.ts` and deploy output):**
  - `USER_STATE` — SQLite-backed Durable Object (`UserState`)
  - `SALES_REPORT_WORKFLOW` — Cloudflare Workflow (`learn-mcp-step-14-sales-report` / `GenerateSalesReportWorkflow`)
  - `DB` — D1 auth database (`learn-mcp-step-14-auth`, `0340eb7d-a69c-4e85-a7e5-ba0a6e1a10ef`)
  - `KV` — Workers KV namespace (`953e638c57524a7c885d34549690f1c8`)
  - `ORDER_IMPORTS_QUEUE` — Cloudflare Queue (`learn-mcp-step-14-order-imports`, DLQ `learn-mcp-step-14-order-imports-dlq`)
  - `AI` — Workers AI binding
  - Env vars: `ENVIRONMENT` (`"production"`), `BETTER_AUTH_URL`, `CIMD_RELAY_URL` (`/v1/step-14/fetch`), `PASSWORD_KDF_URL` (`/v1/step-14/kdf`)

---

## Implementation Summary

Step 14 puts a standard MCP Tasks (`io.modelcontextprotocol/tasks`, protocol `2026-07-28` / SEP-2663) interface in front of Step 13's durable Cloudflare Workflow (`GenerateSalesReportWorkflow`).

- **Extension registration (`src/tasks.ts`):** `@modelcontextprotocol/server@2.4.0` has no built-in Tasks runtime, so `TasksExtension` registers `tasks/get`, `tasks/update`, and `tasks/cancel` as protocol request handlers via `server.setRequestHandler(...)` with explicit `{ params, result }` schemas (satisfying the SDK's era gate for reused names `tasks/get` and `tasks/cancel`) and advertises `capabilities.extensions["io.modelcontextprotocol/tasks"] = {}` on `server/discover`.
- **Workflow-backed state:** Every task ID is a `GenerateSalesReportWorkflow` instance ID (`run_id` in `public.reports`). Status and progress are derived from the durable report row and Workflow run rather than Worker memory:
  - `working` — report queued or running (`queued`, `init-report-record`, `load-and-summarize-sales`, `awaiting_approval`, `verify-authority-and-publish`, etc.)
  - `input_required` — multi-year report (> 12 months) paused at `awaiting-size-confirmation` with an embedded `elicitation/create` confirmation request in `inputRequests.confirm`
  - `completed` — report published, with summary and `publishedAt` returned inline in `result`
  - `failed` — report failed or refused (non-cancelled)
  - `cancelled` — task cancelled (terminates the Workflow instance and records refusal/cancellation)
- **Capability-aware `generate_sales_report` (`src/server.ts`, `src/tasks.ts`):**
  - `clientSupportsTasks(extra)` checks `extra.mcpReq.envelope["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]` and rejects missing or malformed values.
  - When negotiated: returns a flat `2026-07-28` `CreateTaskResult` (`resultType: "task"`, top-level `taskId`, `status`, `createdAt`, `lastUpdatedAt`, `ttlMs: null`, `pollIntervalMs: 2000`, `statusMessage`) with no nested `task` wrapper or `structuredContent.task`.
  - When NOT negotiated: returns a normal `resultType: "complete"` result containing `runId`, `orgId`, `reportYear`, `status: "queued"`, `monthsCovered`, `requiresConfirmation`, and guidance to track progress with `get_report_status`, without starting a second Workflow.
- **Timing fields:** Task descriptors use `ttlMs` and `pollIntervalMs` instead of the deprecated `2025-11-25` `ttl` and `pollInterval` names.
- **Elicitation & confirmation (`tasks/update`):** Reads the user's confirmation answer from `ctx.mcpReq.inputResponses` (because SDK `2.4.0` lifts `inputResponses` out of `params` before calling the handler). Accepts explicit `accept`/`decline`/`cancel` answers and rejects bare calls with no answer.
- **Tenant isolation, ownership & runtime authority:**
  - Tenant context (`orgId`, `userId`, `role`, `tier`) is resolved from the verified OAuth token and re-checked against D1 on every request.
  - A foreign company's task ID, an unknown task ID, and a removed member all receive the identical `"Task not found."` error on `tasks/get`, `tasks/update`, and `tasks/cancel`.
  - Only the task starter or a company admin may cancel a task (`tasks/cancel`); only the starter may answer a size confirmation (`tasks/update`), and membership is re-checked right before resuming the Workflow (a removed member cancels the task instead).
  - Cancellation writes `status = 'refused'`, `current_step = 'cancelled'` and terminates the Workflow instance so a later publish cannot succeed.
- **UI widget:** `widgets/task-status/TaskStatusApp.tsx` renders the `TaskStatus` MCP Apps widget (`ui://widgets/task-status.html`) showing progress steps, `Needs confirmation` banner, and finished report metrics. It polls `get_report_status` because sandboxed MCP Apps widgets can only invoke tools, not arbitrary MCP protocol methods.

---

## How to Use

| Operation | Type | Purpose |
| --- | --- | --- |
| `generate_sales_report` | Tool | Starts a sales report Workflow. Returns a flat `CreateTaskResult` (`resultType: "task"`) when the caller negotiates `io.modelcontextprotocol/tasks`, or a `resultType: "complete"` fallback pointing to `get_report_status` when it does not. Supports `year` or `from`/`to` (`YYYY-MM`); ranges > 12 months require size confirmation. |
| `tasks/get` | Protocol method | Polls `{ taskId }` and returns status, `ttlMs`, `pollIntervalMs`, `statusMessage`, plus `inputRequests` (`input_required`), `result` (`completed`), or `error` (`failed`). |
| `tasks/update` | Protocol method | Sends `{ taskId, inputResponses: { confirm: { action: "accept" \| "decline" \| "cancel", content?: { confirm: boolean } } } }` to resume or cancel a task waiting in `input_required`. |
| `tasks/cancel` | Protocol method | Terminates the backing Workflow instance and marks the task `cancelled` (owner or company admin only). |
| `start_sales_report` | Fallback tool | Starts the same durable Workflow and returns `runId` for clients that do not use Tasks. |
| `get_report_status` | Fallback tool | Returns report step, status, `taskStatus`, refusal/error reason, and published summary by `runId`. |
| `approve_report` | Tool (admin) | Approves or rejects a run waiting in `awaiting_approval`. |

Run locally from `step-14-tasks/`:

```bash
npm install
npm run typecheck
npm run build
npm test
node --check scripts/verify-live.mjs
```

Live two-tenant verifier (interactive terminal required for hidden password input):

```bash
node --env-file=.env.step14 scripts/verify-live.mjs
```

---

## Client Support & Manual Test Matrix

Based on actual manual tests against `learn-mcp-step-14` after deploying version `ef08f07a-6604-4a0a-87ac-1bf9da681729` (see [MCP extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)):

| Client | Connected & Tools Discovered | Negotiated `io.modelcontextprotocol/tasks`? | Observed Behavior | Status |
| --- | --- | --- | --- | --- |
| **Claude** (`claude.ai` / custom connector `14-tasks`) | Yes (`claude-mcp.png`) | **No** (on tested session/connector) | Called `generate_sales_report` for `2024-01` to `2026-06` (30 months). Server returned the safe `complete` fallback (`Run 61f7d290-141c-47a9-9fba-05aed768c2b7`), `TaskStatus` widget rendered `Needs confirmation` / `awaiting-size-confirmation`, Claude tracked status with `get_report_status`, saw `taskStatus: input_required` and `requiresConfirmation: true`, received no client elicitation prompt, and paused cleanly without claiming completion (`claude.png`, `claude1.png`). | **Fallback works; native Tasks not negotiated on this test session** |
| **ChatGPT** (custom MCP server `14-tasks`) | Yes (`chatgpt.png`) | **No** | Previously failed with `UNAVAILABLE: McpServerError: MCP task result requires the negotiated Tasks extension` before capability gating. After version `ef08f07a-6604-4a0a-87ac-1bf9da681729`, calling `generate_sales_report` (> 1 year, 24 months) no longer throws that error and renders the `TaskStatus` widget (`Run 632e8bb2-6f1f-42fb-9595-05f2c90c7c80`, `Needs confirmation`, `awaiting-size-confirmation`). Text below the widget is scrolled out of view in `chatgpt.png`. | **Fallback works; native Tasks unsupported / not negotiated** |

Neither manual client test completed a native `tasks/get` → `tasks/update` → `completed` cycle end-to-end because neither tested client session negotiated `io.modelcontextprotocol/tasks` on the wire.

---

## Verification Results

### Local automated suite (current deployed code — PASS)

| Check | Result | Details |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | `cf workers types && tsc && tsc -p widgets/tsconfig.json` (exit 0) |
| `npm run build` | **PASS** | 4 self-contained widget bundles + Vite SSR build in 927ms (pre-existing unrelated `[INEFFECTIVE_DYNAMIC_IMPORT] src/tenant.ts` warning) |
| `npm test` | **PASS** | **15 / 15 test files, 121 / 121 tests passed** (Vitest + `@cloudflare/vitest-plugin`, 60.56s) |
| `node --check scripts/verify-live.mjs` | **PASS** | Valid syntax (exit 0) |
| `git diff --check` | **PASS** | No whitespace/conflict issues (exit 0) |

Coverage in `test/tasks.test.ts` (19 / 19 tests):
- Report-layer authorization: foreign vs. unknown indistinguishability, owner/admin cancellation, cancellation preventing publish, removed member cancelling a waiting task, starter-only confirmation forwarding.
- Wire-level Tasks protocol (`io.modelcontextprotocol/tasks` advertised by test clients, strict `ttlMs`/`pollIntervalMs` schema, no legacy `ttl`/`pollInterval`, no `_resolveOutboundCodec` patching): capability advertisement, `working` / `input_required` / `completed` / `failed` / `cancelled` projection, foreign ≡ unknown `"Task not found."`, bare `tasks/update` rejection + cancel authorization, removed member refused on `get`/`update`/`cancel`.
- Lifted `inputResponses` regression tests: owner accept forwards `report-confirm` (`confirmed: true`), explicit decline forwards `confirmed: false`, foreign validly-answered `tasks/update` returns `"Task not found."`.
- Registration & capability gating: idempotent attach, single-extension guard, connected-server guard, flat `CreateTaskResult` when Tasks is negotiated (directly pollable via `tasks/get`), unpatched `client.callTool()` returning `resultType: "complete"` with `get_report_status` guidance when Tasks is not negotiated, malformed capability declarations rejected as non-negotiated.

### Live verifier (`scripts/verify-live.mjs` → `post-deploy-live-verification.log`) — **PASS (27 / 27 checks)**

Recorded in [post-deploy-live-verification.log](post-deploy-live-verification.log) (3,365 bytes, completed `2026-12-23T10:50Z` / `15:50 PKT`, ~59 minutes after version `ef08f07a-6604-4a0a-87ac-1bf9da681729` was deployed at `09:50:57Z` with no subsequent deploy; note the log itself does not echo the Worker version ID string, though its output lines match the updated unpatched verifier and post-deploy server behavior):

- **Auth & baseline:**
  - Unauthenticated `POST /mcp` returned HTTP `401` with `WWW-Authenticate` challenge.
  - OAuth PKCE + MCP connect (advertising `io.modelcontextprotocol/tasks`) passed for **Axora** (`umarofficial0121@gmail.com`) and **Stockroom Enterprise** (`enterprise@axora.com`).
  - Baseline tools, 4 MCP Apps widgets, and Skills extension passed for both tenants.
- **Queues & cross-tenant isolation:**
  - Axora `bulk_import_orders` / `get_import_status`: `importId=f48fc192-bf63-4df6-a0f6-1383d0a0b4db` (`done=2`, `failed=1`).
  - Stockroom Enterprise `bulk_import_orders` / `get_import_status`: `importId=bd742fe5-c617-4015-a38c-e70166513f0b` (`done=2`, `failed=1`).
  - Cross-tenant `get_import_status` isolation passed.
- **Fallback Workflows & cross-tenant isolation:**
  - Axora `start_sales_report` → `awaiting_approval` → approved & published: `runId=d786d531-410c-4d9b-b64a-139e934d0146` (`totalOrders=35`), duplicate rejected.
  - Stockroom Enterprise `start_sales_report` → `awaiting_approval` → approved & published: `runId=0212dc1b-a7d4-4d48-aabd-75aa90dad84a` (`totalOrders=35`), duplicate rejected.
  - Cross-tenant `get_report_status` and `approve_report` isolation passed.
- **MCP Tasks extension (negotiated — flat `CreateTaskResult`):**
  - Tasks extension advertised by both tenants.
  - Axora `generate_sales_report` (Tasks negotiated) returned flat `CreateTaskResult`: `taskId=bc25423e-6832-4f70-9a18-1b0b395f6530`, `pollIntervalMs=2000`.
  - Stockroom Enterprise `generate_sales_report` (Tasks negotiated) returned flat `CreateTaskResult`: `taskId=274174b9-46e7-4d57-a32e-ef0fced242a4`, `pollIntervalMs=2000`.
  - Both tenants reached `input_required` via `tasks/get`.
  - Cross-tenant `tasks/get`, `tasks/update` (strict `"Task not found."` check), and `tasks/cancel` isolation passed.
  - `tasks/update` confirmation accepted and both tasks resumed (`status=working`).
  - `tasks/cancel` authorized and `tasks/get` reported `cancelled` for both tasks.
  - Small-report Tasks lifecycle (`tasks/get` progress → `completed`): Axora (`totalOrders=35`, `publishedAt=Wed Dec 23 2026 10:49:30 GMT+0000`) and Stockroom Enterprise (`totalOrders=35`, `publishedAt=Wed Dec 23 2026 10:50:02 GMT+0000`).
- **MCP Tasks fallback (non-negotiated — `resultType: "complete"`):**
  - Axora `generate_sales_report` (Tasks NOT negotiated) returned `resultType=complete` (`runId=db6ed019-d15a-40b8-b665-3b9f9dfe62ea`).
  - Stockroom Enterprise `generate_sales_report` (Tasks NOT negotiated) returned `resultType=complete` (`runId=fa86309c-7bc5-4960-9ace-f26648718cd1`).

---

## Screenshots

All screenshots are valid PNG files saved in `step-14-tasks/`:

- **Claude:**
  - `claude.png` (645 × 848 RGBA PNG) — `14-tasks` connector call to `generate_sales_report` (30 months, `Run 61f7d290-141c-47a9-9fba-05aed768c2b7`), rendered `TaskStatus` widget in `Needs confirmation` / `awaiting-size-confirmation`, and fallback note explaining the client did not negotiate Tasks.
  - `claude1.png` (645 × 848 RGBA PNG) — continuation showing `get_report_status` trace (`taskStatus: input_required`, `requiresConfirmation: true`), no client elicitation prompt received, and clean pause without falsely claiming completion.
  - `claude-mcp.png` (1920 × 304 RGBA PNG) — Claude Plugins UI showing `Connected to 14-tasks · Custom connector · learn-mcp-step-14.fde-hackathon-second.workers.dev`.
- **ChatGPT:**
  - `chatgpt.png` (1631 × 962 RGBA PNG) — `Report Task Status Test` showing `generate_sales_report` (24 months, `Run 632e8bb2-6f1f-42fb-9595-05f2c90c7c80`) rendering the `TaskStatus` widget in `Needs confirmation` / `awaiting-size-confirmation` without the earlier Tasks negotiation error.

---

## Honest Limitations & Compatibility Notes

- **SDK `2.4.0` has no Tasks runtime:** `@modelcontextprotocol/server@2.4.0` and `@modelcontextprotocol/client@2.4.0` omit `ext/tasks`. At wire-encode time, the server SDK's `normalizeContentlessToolResult` still appends `content: []` to `resultType: "task"` tool responses because its internal `CallToolResultSchema` requires `content`. On the client side, `Client.callTool()` rejects `resultType: "task"` with `UnsupportedResultType`, so `verify-live.mjs` and `test/tasks.test.ts` inspect `CreateTaskResult` via an unpatched `fetch` JSON-RPC request carrying the SEP-2243 `mcp-name` header.
- **No native Tasks negotiation observed in manual Claude/ChatGPT sessions:** Although Anthropic announced Tasks GA on November 24, 2026, the tested Claude connector session did not negotiate `io.modelcontextprotocol/tasks` on the wire (and ChatGPT does not support SEP-2663 Tasks natively yet). If you want to verify why Claude omitted the capability, inspect inbound `_meta["io.modelcontextprotocol/clientCapabilities"]` for that request.
- **ChatGPT screenshot viewport:** `chatgpt.png` captures the prompt and rendered widget cleanly, but any assistant summary below the widget is scrolled past the bottom edge.
- **Stray paused manual test runs:** `claude.png` (`61f7d290-141c-47a9-9fba-05aed768c2b7`) and `chatgpt.png` (`632e8bb2-6f1f-42fb-9595-05f2c90c7c80`) were left paused at `awaiting-size-confirmation` during manual testing; they are not auto-published.
- **Not yet recorded in `NOTES.md` / Git:** Optional `Practice:` line, pushing local commit `8dce940` and tag `step-14-done`, and updating the submission form.

---

## Reflection

- **What I learned:** Protocol extensions in MCP `2026-07-28` are negotiated per request via `_meta["io.modelcontextprotocol/clientCapabilities"]`, and returning `resultType: "task"` unconditionally (or with a mixed `2025-11-25` nested `task` / `ttl` / `pollInterval` shape) breaks compliant clients even when a permissive test harness passes.
- **What was hard, and how I got past it:** Debugging the gap between the passing verifier and failing Claude/ChatGPT sessions exposed two hidden issues—a monkey-patched `_resolveOutboundCodec` masking the hybrid response shape, and `ctx.mcpReq.inputResponses` being lifted out of `params` by SDK `2.4.0`. Reading the installed SDK source directly let me remove the mask, enforce strict `ttlMs`/`pollIntervalMs` flat schemas, gate `resultType: "task"` on real capability negotiation, and add the missing SEP-2243 `mcp-name` header.
- **What I will learn next on my own:** How to capture and inspect raw `2026-07-28` request envelopes safely in production observability (Step 17) and how official client runtimes adopt `@modelcontextprotocol/ext-tasks` once shipped.
