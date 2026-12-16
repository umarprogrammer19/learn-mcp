# Step 07 Tenancy Architecture & Decision Record (`TENANCY.md`)

## 1. Isolation Model Comparison

| Dimension | Shared Schema + RLS (Pool) | Schema per Tenant (Bridge) | Dedicated Database / Neon Branch per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation via `org_id` keys + `FORCE ROW LEVEL SECURITY` (`app.tenant_id` per transaction) + `NOBYPASSRLS` connector role. | Namespace isolation per tenant schema, but shares one Postgres cluster/database catalog and connection pool. | Physical/catalog isolation in a separate Neon database/branch with its own Hyperdrive binding. |
| **Cost** | Lowest: one Neon database + one Hyperdrive config serves hundreds of standard tenants. | Low-to-moderate: single database, but Postgres catalog bloat grows with schema count. | Highest: dedicated Neon database/branch and separate Hyperdrive config per enterprise tenant. |
| **Migrations** | Run once per database. | Must loop across every tenant schema (`N` times); partial failures leave schema drift. | Automated runner applies the same numbered migrations across shared + all registered dedicated databases. |
| **Noisy Neighbours** | Shared compute/IOPS; requires per-tenant rate limits and pagination. | Shared compute/IOPS across all schemas in one database. | Isolated compute/storage/pooling for enterprise workloads. |
| **Backups & Restore** | Point-in-time restore affects all shared tenants together. | Point-in-time restore still scoped at database level. | Independent backup/restore and retention per enterprise tenant. |
| **Compliance** | Strong logical separation, but shared tables may not satisfy strict enterprise contracts. | Moderate; still shares one database instance. | Meets enterprise contractual/regulatory requirements for dedicated data residency and sign-in. |

## 2. Decision

We use a **hybrid isolation model**:
- **`shared` tier (default):** Standard companies share the Step 07 Neon database (`step-07`) with `FORCE ROW LEVEL SECURITY`, `NOBYPASSRLS` (`mcp_connector`), and transaction-scoped `set_config('app.tenant_id', $1, true)`.
- **`enterprise` tier:** Enterprise companies (e.g., Stockroom's large retailer) receive a dedicated Neon database/branch (`step-07-enterprise`) wired through its own Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`), running the exact same schema and RLS migrations.

All tier selection is hidden behind **one tenant router** (`forTenant(ctx, fn)`). No MCP tool, resource, or prompt inspects `ctx.tier` or chooses a database binding directly.

## 3. Tenant Context & Touchpoints Inventory

Every request resolves `{ orgId, userId, role, tier }` **once** from the verified Better Auth OAuth token and re-checks active D1 `member` + `tenants` rows on every call (so removed members or demoted admins lose access immediately on the next request):

1. **MCP Tools (`src/server.ts`):** `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`, `list_company_members`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`. None accept `org_id` or `user_id` as input.
2. **Database Router (`src/db.ts`):** `forTenant(env, ctx, fn)` resolves `shared` (`env.HYPERDRIVE`) vs. `enterprise` (`env.HYPERDRIVE_ENTERPRISE`) from `ctx.tier` / `tenants` lookup and sets `app.tenant_id` per transaction.
3. **Workers KV (`src/tenant.ts`):** All cache keys use `tenantKey(ctx, ...parts)` → `org:<orgId>:...` (e.g., `org:<orgId>:settings`).
4. **Future Primitives (`src/tenant.ts`):** `tenantObjectName(ctx)` (`org:<orgId>`) for Durable Objects and `TenantEnvelope` (`{ orgId, userId, requestId }`) for Queues, Workflows, Tasks, and Events.
5. **Logs & Errors:** Never log row payloads, customer PII, or connection strings; return identical `"not found"` errors for missing and cross-tenant records.

## 4. Known Limits & Cross-Tenant Test Results

- **Invitation acceptance:** Because this server sends no outbound email, invitations are accepted on `/accept-invitation` only when an authenticated user is signed in with a verified email matching the invitation email.
- **D1 tenant registry (`migrations/0003_tenants.sql`):** Maps every `org_id` to its `tier` (`shared` | `enterprise`), allowlisted `database_binding` (`HYPERDRIVE` | `HYPERDRIVE_ENTERPRISE`), and `status` (`active` | `suspended` | `closed`). `ensurePersonalOrganization` registers new personal orgs as `shared` / `HYPERDRIVE` automatically.
- **Cross-tenant suite (`test/tenancy/isolation.test.ts`):** Verifies `tenantKey` / `tenantObjectName` formatting, per-request D1 membership/role re-checks (removed members and demoted admins lose access immediately), suspended-tenant fail-closed behavior, `shared` vs. `enterprise` Hyperdrive routing with no fallback, RLS enforcement even without a SQL `WHERE` clause, KV settings cache isolation, admin-only settings/invitation/removal guards, and static boundary checks on `src/server.ts`.
