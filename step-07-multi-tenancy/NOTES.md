https://learn-mcp-step-07.uf-firstmcp.workers.dev/mcp

## Step 07: Multi-Tenant MCP Servers and Databases

### Architecture & Verified Tenant Identity
- **OAuth + D1 Tenant Resolution (`src/auth.ts`, `src/index.ts`, `src/tenant.ts`):** `customAccessTokenClaims` embeds `orgId` into the verified OAuth access token (`sub` = `userId`). Every `/mcp` request passes through `requireMcpAuth`, and `resolveVerifiedTenantContext` re-queries D1 (`member` ⋈ `organization` ⋈ `tenants`) on every call.
- **Fail-Closed & Immediate Revocation:** Missing memberships, non-active tenants (`status !== "active"`), invalid roles, or mismatched `(tier, database_binding)` pairs return `null` (rejected). Removed members and demoted admins lose access on their very next request. No tool accepts `org_id` or `user_id` as input.
- **Hybrid Isolation Router (`src/db.ts`, `TENANCY.md`):** `forTenant(env, ctx, operation)` maps `shared` → `HYPERDRIVE` and `enterprise` → `HYPERDRIVE_ENTERPRISE` via a strict allowlisted `switch` (`ALLOWED_BINDING_BY_TIER`) with zero fallback, setting transaction-local `set_config('app.tenant_id', $1, true)` inside `BEGIN`…`COMMIT`.

### Company Tools, KV Cache & Invitations (`src/company.ts`, `src/server.ts`, `src/index.ts`)
- `list_my_companies`: Lists active organizations the signed-in user belongs to, with role, tier, and `isCurrent` flag (no `switch_company` tool; switching companies requires reconnecting).
- `get_company_settings` / `update_company_settings`: Reads/writes `public.company_settings` in Neon under forced RLS and caches per tenant in KV under `tenantKey(ctx, "settings")` (`org:<orgId>:settings`, invalidated on update). Updates require `admin` role.
- `invite_member` / `remove_member`: Admin-only D1 `invitation` creation (7-day expiry) and `member` deletion (blocks self-removal and removing the last admin).
- `/accept-invitation`: Requires an authenticated Better Auth session with `emailVerified = true` matching the invited email.

### Infrastructure & Deployment (Non-Secret Configuration)
- **Worker:** `learn-mcp-step-07` (`https://learn-mcp-step-07.uf-firstmcp.workers.dev`, Version ID `41fd6dc3-e956-4fc8-a801-d90eaa472783`, secrets configured: `BETTER_AUTH_SECRET`, `CIMD_RELAY_HMAC_SECRET`, `RELAY_NONCE_STORE_SECRET`; no `DATABASE_URL` secret).
- **D1 (`DB`):** `learn-mcp-step-07-auth` (`d1c8c71e-940a-40a2-8321-ba10f4dc8877`), migrations applied in order: `migrations/initial.sql`, `migrations/0002_relay_nonces.sql`, `migrations/0003_tenants.sql`.
- **KV (`KV`):** `learn-mcp-step-07-kv` (`f1e82e00486b4995a200c672d6fe38de`).
- **Neon Project (`learn-mcp-stockroom` / `mute-hall-64161465`):**
  - Shared branch `step-07` (`br-bitter-heart-beqr0ka1`) → Hyperdrive `learn-mcp-step-07-hyperdrive` (`a0c665e5dee64fa79992f35f778fef6c`, `caching: { disabled: true }`).
  - Enterprise branch `step-07-enterprise` (`br-frosty-base-benawefo`, schema-only from `step-06`) → Hyperdrive `learn-mcp-step-07-enterprise-hyperdrive` (`b679ee6e69904ad4a858a8b51b85c0fa`, `caching: { disabled: true }`).
  - Both branches have identical migrations `db/migrations/001`–`007` (`npm run db:migrate:all`), `ENABLE` + `FORCE ROW LEVEL SECURITY` with `USING` + `WITH CHECK` on all 6 tables (`customers`, `categories`, `products`, `orders`, `order_items`, `company_settings`), `mcp_connector` (`rolsuper = false`, `rolbypassrls = false`), and `TRUNCATE` revoked.
- **Shared Render Relay (`step-04-cimd-node-relay`):** Route `/v1/step-07/fetch` configured with `CIMD_RELAY_HMAC_SECRET_STEP_07`, `CIMD_RELAY_NONCE_URL_STEP_07`, and `CIMD_RELAY_NONCE_SECRET_STEP_07`.

### Live Verification, Client Testing & Screenshots
- **Tenants Tested:**
  - **Shared:** `Axora` (`6734d548-1ba1-4abd-9ee6-4875f2e925db`, `HYPERDRIVE`) — 20 orders (`$6,460.00` revenue).
  - **Enterprise:** `Stockroom Enterprise` (`b35d58ac-254f-488c-934d-a37b9eb2a7dd`, `HYPERDRIVE_ENTERPRISE`) — 3 orders (`ENT-ORD-1001`–`1003`, `$28,500.00` revenue, `EUR` / fiscal year month `4` / threshold `25000.00`).
- **Live Endpoints & Relay:** `/.well-known/oauth-protected-resource/mcp` (`200`), `/.well-known/oauth-authorization-server` (`200`), unauthenticated `POST /mcp` (`401`), `/internal/production/relay-nonce` (`403` invalid auth, `201` reserve, `409` replay), Render `/health` (`200`), signed `/v1/step-07/fetch` (`200`, `x-cimd-relay-auth: accepted`), and signed replay (`401`).
- **`mcp_connector` RLS Verification:** Shared connector sees only Axora's 20 orders and `0` rows for `ENT-ORD-1001`; enterprise connector sees only Stockroom Enterprise's 3 orders and `0` rows for guessed Axora IDs; cross-tenant `INSERT`/`UPDATE` rejected (`42501`).
- **Claude & ChatGPT Testing (Operator-Verified):** Connected both shared (`Axora`) and enterprise (`Stockroom Enterprise`) accounts in Claude and ChatGPT; verified `list_my_companies`, `get_company_settings`, reversible `update_company_settings` test & restoration, tenant-isolated sales data, and cross-tenant refusal.
- **Screenshots committed in `step-07-multi-tenancy/`:** `claude.png`, `claude-connected-plugin.png`, `claude1.png`, `claude2.png`, `chatgpt.png`, `chatgpt-connected.png`.

### Automated Checks
- `npm run typecheck` (`cf workers types && tsc`): passed (0 errors).
- `npm run build` (`vite build`): passed (846 modules).
- `npm test` (`vitest run`): 6 test files passed (6), 59 tests passed (59), including `test/tenancy/isolation.test.ts` (7/7).
- `git diff --check`: passed.

### Limitations & Remaining Actions
- `resolveActiveMembership` selects `LIMIT 1` from `member`, so multi-company demonstration uses two separate user accounts (no `/consent` org switcher for a single multi-org user).
- `npm run test:db` was not run locally because `.dev.vars` is not configured; live Neon RLS was verified directly against `step-07` and `step-07-enterprise` using `mcp_connector`.
- Rotate the two temporary test account passwords if needed, then commit, tag `step-07-done`, push via GitHub Desktop, and update the submission form.

## Reflection
I learned how to combine D1 tenant registry lookups, a single allowlisted Hyperdrive router (`forTenant`), and Postgres forced RLS so tools stay unaware of whether a company runs on a shared or dedicated database.
The hardest part was applying `005_connector_role.sql` to the schema-only `step-07-enterprise` Neon branch where `mcp_connector` already existed and `ALTER ROLE` failed with permission denied; I fixed it by checking `rolbypassrls` and `rolsuper` instead of re-altering the role.
Next I will learn how to build tenant-scoped semantic search with `pgvector` and `bge-m3` embeddings on Workers AI in Step 08.
