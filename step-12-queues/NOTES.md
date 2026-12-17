# Step 12 notes: Background work with Queues

Live server: https://learn-mcp-step-12.uf-firstmcp.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

Added asynchronous bulk CSV order imports backed by Cloudflare Queues (`learn-mcp-step-12-order-imports`) and a Dead-Letter Queue consumer (`learn-mcp-step-12-order-imports-dlq`) to the remote MCP server on Cloudflare Workers Free:

- **Migration `011_order_imports.sql` & `012_import_enqueueing_state.sql`:** Added tenant-scoped `public.imports` and `public.import_row_results` tables (with `ENABLE` + `FORCE ROW LEVEL SECURITY`, `mcp_connector` least-privilege grants, `REVOKE TRUNCATE`, and `(org_id, import_id, row_number)` primary key), plus the `'enqueueing'` state for the Two-Phase Durable Enqueue Protocol across both Neon branches (`step-12` and `step-12-enterprise`).
- **Producer tool (`bulk_import_orders` in `src/server.ts` & `src/imports.ts`):** Admin-only, rate-limited tool that validates CSV headers (`customer_id,product_id,quantity,order_date`) and size limits (`256 KB`, `500` rows max), inserts `status = 'enqueueing'`, splits rows into batches of `50`, sends them via `ORDER_IMPORTS_QUEUE.sendBatch()`, and transitions `enqueueing` → `queued` on success (or `enqueueing` → `failed` on enqueue failure), returning `importId` immediately.
- **Main Queue consumer (`handleOrderImportsBatch` in `src/imports.ts` & `src/index.ts`):** Locks the parent `public.imports` row (`SELECT ... FOR UPDATE`), retries if still `'enqueueing'`, acknowledges without writing if `'failed'` or `'refused'`, re-verifies current D1 membership and `admin` role before every batch (refusing mid-import revoked/demoted users), inserts valid orders idempotently (`import:${importId}:row:${rowNumber}`), records per-row `SalesInputError` failures without failing valid sibling rows, retries transient DB errors, and serializes final counts.
- **DLQ consumer (`handleOrderImportsDlqBatch`):** Marks exhausted messages' unrecorded rows `'failed'` with a DLQ reason and finalizes `public.imports` (`failed` or `completed_with_errors`).
- **Status tool (`get_import_status`):** Read-only tool scoped strictly to `org_id` + `user_id`, returning `processedRows`, `failedRows`, `pendingRows`, `finished`, `refusalReason`, and row-level failure details.
- **Looking ahead — File Uploads:** Inline CSVs are capped at `256 KB` / `500` rows so bytes do not overwhelm model context. Once clients support the MCP File Uploads extension, `bulk_import_orders` can issue a pre-signed upload URL to Cloudflare R2 under an `org:<orgId>:` key and pass that object reference to the queue producer instead of raw CSV text.

Commands:
```bash
npm run typecheck
npm run build
npm test
git diff --check
```

## Deployment & Infrastructure Identifiers

- **Worker URL:** `https://learn-mcp-step-12.uf-firstmcp.workers.dev` (MCP endpoint: `/mcp`)
- **Deployed Version ID:** `b8c0acde-3849-42df-8801-005b2d29fc0d`
- **Compatibility Date:** `2026-12-17` (`cloudflare.config.ts`)
- **D1 (`DB`):** `learn-mcp-step-12-auth` (`f87e7008-433c-42a5-ab5a-62b792f4b35f`)
- **KV (`KV`):** `3c233e8079d74969bbcddecb195e6dc1`
- **Durable Object (`USER_STATE`):** `UserState` (`exports.durableObject({ storage: "sqlite" })`)
- **Queues (`ORDER_IMPORTS_QUEUE`):**
  - Main queue: `learn-mcp-step-12-order-imports` (`dc8f00972bac419f8de10223912e2563`) — producer + consumer (`maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 3`, `retryDelay: 5`, `deadLetterQueue: "learn-mcp-step-12-order-imports-dlq"`)
  - DLQ: `learn-mcp-step-12-order-imports-dlq` (`f4c8834475874b86b9c6fa09346fe45c`) — consumer (`maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 1`)
- **Neon Project (`jolly-wind-59582502`):**
  - Shared branch: `step-12` (`br-frosty-heart-bdkzhugd`, migrations `001`–`012`)
  - Enterprise branch: `step-12-enterprise` (`br-falling-glade-bde5u9kk`, migrations `001`–`012`)
- **Hyperdrive:** `0` new Hyperdrive configurations created (account at `10/10` Free-plan limit; Steps 01–11 untouched).
- **Worker Secrets configured (values never stored in repo):** `BETTER_AUTH_SECRET`, `CIMD_RELAY_HMAC_SECRET`, `RELAY_NONCE_STORE_SECRET`, `PASSWORD_KDF_HMAC_SECRET`, `SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`

## Tenant Architecture, Security Controls & Render Relay

- **Dual Direct-TLS Tenant Routing (`src/db.ts`):** Both Shared (`SHARED_DATABASE_URL`) and Enterprise (`ENTERPRISE_DATABASE_URL`) resolve strictly from verified `TenantContext` (`tier` + `databaseBinding`) to their dedicated Neon `-pooler` endpoints with `sslmode=require|verify-ca|verify-full` over `pg@8.23.1` (`pg-cloudflare`).
- **Untrusted Queue Envelope & Runtime Authority:** Queue messages carry `{ orgId, userId, requestId }`, which the consumer treats as untrusted hints and re-verifies against D1 (`resolveVerifiedTenantContext` + `role === "admin"`) before every batch.
- **Two-Phase Enqueue & Serialized Finalization:** `enqueueing` → `queued`/`failed` combined with `SELECT ... FOR UPDATE` in `handleOrderImportsBatch` and `recomputeImportTotals` prevents orders from committing after a failed enqueue and serializes concurrent batch finalization.
- **Render Free Relay & Password KDF (`step-04-cimd-node-relay.onrender.com`):**
  - `CIMD_RELAY_URL`: `/v1/step-12/fetch` (`CIMD_RELAY_HMAC_SECRET_STEP_12`)
  - `PASSWORD_KDF_URL`: `/v1/step-12/kdf` (`PASSWORD_KDF_HMAC_SECRET_STEP_12`)
  - Nonce store: `https://learn-mcp-step-12.uf-firstmcp.workers.dev/internal/production/relay-nonce` (`CIMD_RELAY_NONCE_URL_STEP_12`, `CIMD_RELAY_NONCE_SECRET_STEP_12`)

## Verification Results

### Live Production Verification (Observed)
- **Auth & Metadata:** `/.well-known/oauth-protected-resource` → `HTTP 200`; unauthenticated `POST /mcp` → `HTTP 401`.
- **Render Relay & KDF:** `/v1/step-12/fetch` valid HMAC → `200` (`x-cimd-relay-auth: accepted`), replay nonce → `401`, invalid HMAC → `401`; `/v1/step-12/kdf/hash` → `200`, `/v1/step-12/kdf/verify` → `200` (`valid: true`).
- **Shared (`Axora` — `umarofficial0121@gmail.com`):** OAuth PKCE + MCP connect, direct TLS routing (`SHARED_DATABASE_URL`), `bulk_import_orders` + `get_import_status` (`import_id: 28d1c12f-9125-402b-a54a-315c6e8fdaac`, `status: completed_with_errors`, `total_rows: 3`, `processed_rows: 2`, `failed_rows: 1`, `imported_orders: 2`) → **PASS**.
- **Enterprise (`Stockroom Enterprise` — `enterprise@axora.com`):** OAuth PKCE + MCP connect, direct TLS routing (`ENTERPRISE_DATABASE_URL`), `bulk_import_orders` + `get_import_status` (`import_id: 3009116f-604b-4b1f-9c5c-e88baef096f2`, `status: completed_with_errors`, `total_rows: 3`, `processed_rows: 2`, `failed_rows: 1`, `imported_orders: 2`) → **PASS**.
- **Cross-Tenant `get_import_status` Isolation:** Verified live (`isError: true` when querying the other tenant's `importId`) → **PASS**.
- **Live Queue & DLQ Metrics (`npx cf queues metrics get`):** `backlog_count: 0`, `backlog_bytes: 0` on both `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`.

### Automated Vitest Suite (Cloudflare Workers Runtime)
- `npm run typecheck`: **PASS**
- `npm run build`: **PASS** (3 MCP App widget bundles + Worker bundle)
- `npm test`: **PASS** (`13` test files, `95` tests passed; `test/imports.test.ts` `12/12` passed)
- `git diff --check`: **PASS**
- **Vitest-Only Fault-Injection & Race Tests (Not Fault-Injected on Live Production):** Transient DB `retry()`, DLQ exhaustion finalization, duplicate queue delivery idempotency, partial `sendBatch()` failure / `enqueueing` race protection, mid-import D1 membership revocation, and mid-import admin→member role demotion were verified deterministically in `test/imports.test.ts` (production has no fault-injection backdoor and live admin accounts were kept intact).

### Manual Client Verification
- **Claude:** Pending manual UI testing (`claude.png` screenshot to be captured).
- **ChatGPT:** Pending manual UI testing (`chatgpt.png` screenshot to be captured).

## Practice

Practice: (pending)

## Reflection

- What I learned: Designing at-least-once Cloudflare Queue consumers with a two-phase `'enqueueing'` → `'queued'`/`'failed'` state machine, `SELECT ... FOR UPDATE` row locking, idempotent `(org_id, import_id, row_number)` tracking, and runtime D1 membership/role re-checks before every batch.
- What was hard, and how I got past it: Staying on Cloudflare Free with 10/10 Hyperdrive configs used by routing both Shared and Enterprise over `pg-cloudflare` direct Neon pooled TLS, and eliminating the producer/consumer race where a consumer could process a batch before a failed `sendBatch()` rolled back.
- What I will learn next on my own: Orchestrating multi-step durable execution with Cloudflare Workflows in Step 13.
