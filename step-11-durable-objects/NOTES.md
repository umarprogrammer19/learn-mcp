# Step 11 notes: Per-user state with Durable Objects

Live server: https://learn-mcp-step-11.uf-firstmcp.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

Added per-user SQLite-backed Durable Object state (`UserState`) to the remote MCP server on Cloudflare Workers Free:

- **Draft order tools:** `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` in `src/server.ts`, backed by `UserState` SQLite storage (`draft_state` table) in `src/user-state.ts`.
- **Durable idempotency (`db/migrations/010_draft_idempotency.sql`):** Added `public.orders.idempotency_key` and partial unique index `orders_org_id_idempotency_key_uidx` on `(org_id, idempotency_key) WHERE idempotency_key IS NOT NULL` across both Neon branches (`step-11` and `step-11-enterprise`), so `submit_draft` retries after a crash between Neon persistence and DO cleanup return the original order instead of creating duplicates.
- **Per-user rolling-window write rate limiter:** Atomic synchronous SQLite check/insert in `UserState.checkAndRecordWrite()` enforcing `20` writes per `60_000` ms across all 9 write-capable tools (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `invite_member`, `remove_member`, `update_company_settings`, `add_policy_document`, `update_company_playbook`).
- **24-hour idle draft cleanup:** `UserState` schedules a Durable Object alarm (`DRAFT_IDLE_TTL_MS = 24 * 60 * 60 * 1000`) on draft mutations and safely clears expired drafts on `alarm()`.

Commands:
```bash
npm run typecheck
npm run build
npm test
git diff --check
```

## Deployment & Infrastructure Identifiers

- **Worker URL:** `https://learn-mcp-step-11.uf-firstmcp.workers.dev` (MCP endpoint: `/mcp`)
- **Deployed Version ID:** `38c54495-a7d9-48f6-bb6c-905b42ebcd82`
- **Compatibility Date:** `2026-12-16` (`cloudflare.config.ts`)
- **D1 (`DB`):** `learn-mcp-step-11-auth` (`de772940-371c-4d6d-bb7f-cb6c6f7d3eb9`)
- **KV (`KV`):** `ee541fe35b4940b5b197a5ca3422a1d6`
- **Hyperdrive (`HYPERDRIVE`, shared):** `3a8568a4f5fb4e15b28193ad0c45fe14` (`caching: { disabled: true }`)
- **Neon Project (`jolly-wind-59582502`):**
  - Shared branch: `step-11` (`br-lingering-mode-bdqhwsfq`)
  - Enterprise branch: `step-11-enterprise` (`br-plain-star-bd7kngil`)
  - Migrations applied: `001` through `010` on both branches (`mcp_connector` with `NOBYPASSRLS` and forced RLS preserved)
- **Durable Object (`USER_STATE`):**
  - Class: `UserState` (`exports.durableObject({ storage: "sqlite" })`)
  - Namespace: `learn-mcp-step-11_UserState` (`e1ac79a29ef545649444df4536f09c26`, `use_sqlite: true`)
  - Binding: `USER_STATE` (`bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" })`)
- **Worker Secrets configured (values never stored in repo):** `BETTER_AUTH_SECRET`, `CIMD_RELAY_HMAC_SECRET`, `RELAY_NONCE_STORE_SECRET`, `PASSWORD_KDF_HMAC_SECRET`, `ENTERPRISE_DATABASE_URL`

## Hybrid Shared/Enterprise Database Routing

Cloudflare Free allows 10 Hyperdrive configurations (`9/10` were already in use). To stay strictly on the Free plan without modifying Steps 01–10:

- **Shared tenant (`Axora`, `tier: "shared"`, `database_binding: "HYPERDRIVE"`):** Uses the dedicated Step 11 `HYPERDRIVE` binding (`3a8568a4f5fb4e15b28193ad0c45fe14`).
- **Enterprise tenant (`Stockroom Enterprise`, `tier: "enterprise"`, `database_binding: "HYPERDRIVE_ENTERPRISE"`):** `HYPERDRIVE_ENTERPRISE` in D1 `tenants.database_binding` is a logical tenant-routing identifier (`ALLOWED_BINDING_BY_TIER.enterprise` in `src/db.ts`). Because no Enterprise Hyperdrive binding is attached, `resolveTenantHyperdriveConnectionString()` resolves it to the `ENTERPRISE_DATABASE_URL` Worker Secret, connecting directly to the `step-11-enterprise` Neon pooler (`-pooler.*.neon.tech`) with TLS enforced (`sslmode=require|verify-ca|verify-full`) over `pg@8.23.1` (`pg-cloudflare`).

## Security Controls & Render Relay Integration

- **Server-derived DO identity:** `getUserStateStub()` derives the Durable Object name exclusively on the server via `tenantUserObjectName({ orgId, userId })` (`org:${orgId}:user:${userId}`) from the verified OAuth + D1 membership context. User-supplied `orgId` arguments are rejected by strict Zod schemas.
- **Render Free relay & password KDF (`step-04-cimd-node-relay.onrender.com`):**
  - `CIMD_RELAY_URL`: `/v1/step-11/fetch`
  - `PASSWORD_KDF_URL`: `/v1/step-11/kdf`
  - Both endpoints use HMAC-SHA256 request signing (`x-cimd-timestamp`, `x-cimd-nonce`, `x-cimd-correlation-id`, `x-cimd-signature`) and Worker-backed nonce replay protection (`/internal/production/relay-nonce`), keeping CPU-heavy scrypt off the Worker so Error 1102 does not occur.

## Verification Results

### Automated Local Suite
- `npm run typecheck`: **PASS**
- `npm run build`: **PASS** (3 MCP App widget bundles + Worker bundle)
- `npm test`: **PASS** (`12` test files, `82` tests passed, including DO isolation, concurrent write rate limiting, idempotent `submit_draft` crash recovery, 24h alarm cleanup, and hybrid DB routing)
- `git diff --check`: **PASS**

### Live Production Verification (`scripts/verify-live.mjs`)
- **Worker metadata & auth gate:** `/.well-known/oauth-protected-resource` → `HTTP 200`; unauthenticated `POST /mcp` → `HTTP 401`.
- **Render relay & KDF:** `/health` → `200`; `/v1/step-11/fetch` valid HMAC → `200` (`x-cimd-relay-auth: accepted`), replay nonce → `401`, invalid HMAC → `401`; `/v1/step-11/kdf/hash` → `200`, `/v1/step-11/kdf/verify` → `200` (`valid: true`).
- **Shared tenant (`umarofficial0121@gmail.com` / Axora):** OAuth PKCE + MCP connect, `list_my_companies`, `get_company_settings`, `list_orders`, `get_sales_summary`, `open_order_form`, `clear_draft` / `add_to_draft` / `view_draft` / `submit_draft` order persistence, and cross-tenant draft isolation all **PASS**.
- **Enterprise tenant (`enterprise@axora.com` / Stockroom Enterprise):** OAuth PKCE + MCP connect, reads, widgets, skills, and `add_to_draft` / `view_draft` / `clear_draft` / `submit_draft` via `ENTERPRISE_DATABASE_URL` (`pg-cloudflare` direct Neon pooled TLS) all **PASS**.
- **Concurrent write rate limit (`--rate-limit-only`):** `24` concurrent `clear_draft` calls within `3,795 ms` → `20` accepted, `4` rejected with `"Rate limit exceeded: maximum 20 write-tool calls per minute..."`, `0` transport/other errors; Enterprise DO remained unaffected; Axora recovered after `62` seconds (**PASS**).
- **Cloudflare Worker CPU Telemetry (`workersInvocationsAdaptive`, 2-hour window):** `requests: 170`, `errors: 0`, `subrequests: 210`, `cpuTimeP50: 14,024 µs`, `cpuTimeP75: 26,659 µs`, `cpuTimeP99: 81,942 µs`, `max.cpuTime: 111,882 µs` (zero CPU-limit / Error 1102 failures on Free plan).

### Manual Client Verification Screenshots
- **Claude:** `claude/claude-mcp.png`, `claude/claude.png`, `claude/claude1.png`
- **ChatGPT:** `chatgpt/chatgpt.png`

## Known Limitations & Pending Items

- **Live 24-hour wall-clock alarm expiry:** Not waited out against the live Worker; verified deterministically in `test/user-state.test.ts` with controlled clocks.

## Practice

Practice: (pending)

## Reflection

- What I learned: Keeping per-user state and atomic rolling-window rate limiting inside a SQLite-backed Durable Object keyed by verified `orgId` and `userId`, paired with a database-level `idempotency_key` unique index in Neon for safe `submit_draft` retries.
- What was hard, and how I got past it: Working within Cloudflare Free's 10-Hyperdrive limit by routing Shared through the 10th Hyperdrive slot and Enterprise through `ENTERPRISE_DATABASE_URL` (`pg-cloudflare` direct TLS), plus fixing `verify-live.mjs` timing and auto-consent handling for live concurrent rate-limit verification.
- What I will learn next on my own: Offloading bulk background imports to Cloudflare Queues in Step 12.
