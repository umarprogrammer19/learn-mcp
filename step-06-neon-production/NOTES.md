https://learn-mcp-step-06.uf-firstmcp.workers.dev/mcp

# Step 06 notes: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

## Deployment and architecture

- **Worker:** `learn-mcp-step-06` (`cf` 1.1.0 + `@cloudflare/vite-plugin` 2.0.3, `cloudflare.config.ts`).
- **Auth & relay:** Better Auth on `learn-mcp-step-06-auth` D1 (`4f885350-65d7-4ed0-8999-b9cd8eceb4ed`) for Axora (`6734d548-1ba1-4abd-9ee6-4875f2e925db`), using `/v1/step-06/fetch` on the shared Render Free CIMD relay (`step-04-cimd-node-relay`).
- **Hyperdrive & Neon branches:** Production branch `step-06` (branched from `step-05`) and dev branch `step-06-dev`, accessed in the Worker exclusively through Cloudflare Hyperdrive (`9faf3761426047c496993914d8db8f76`, query caching disabled, no `DATABASE_URL` Worker secret) as the least-privilege `mcp_connector` role (`005_connector_role.sql`, `rolbypassrls = false`).
- **Tools:** Added `list_orders` (date-range, customer, and product filters with keyset cursor pagination), `get_sales_summary` (monthly, product, and customer totals), and `create_order` (strict Zod 4 validation, transactional `orders` + `order_items` insert snapshotting `catalog_price` into `unit_price`), alongside `describe_schema`, `answer_business_question`, `compare_designs`, and `list_company_members`.

## Forced RLS, gap closures, and bug checks

- **Migration `006_row_level_security.sql`:** Enabled and forced RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) on `customers`, `categories`, `products`, `orders`, and `order_items` with `tenant_isolation` (`org_id = current_setting('app.tenant_id', true)`) for both `USING` and `WITH CHECK`, and revoked `TRUNCATE` from `PUBLIC`, `mcp_connector`, and the owner role.
- **Transaction-scoped tenant context:** `forTenant(env, orgId, fn)` opens one Hyperdrive-backed `pg.Client` per tool call, runs `BEGIN`, sets `set_config('app.tenant_id', $1, true)`, commits or rolls back, and closes cleanly so pooled connections never leak tenant state.
- **Planted-bug check results:**
  - Data Matrix (`test/rls-data-matrix.node-test.mjs`) catches `WITH CHECK (true)` (cross-tenant insert succeeds) and queries outside `forTenant` (returns `0` rows).
  - Data Matrix alone does **not** catch a query missing `org_id` in `WHERE` because Forced RLS still hides other tenants' rows; static query inspection (`test/rls-data-matrix.node-test.mjs` and `test/mcp.test.ts`) catches missing `org_id = $N` filters.

## Client testing and telemetry

- **Claude & ChatGPT:** Verified `list_orders`, `get_sales_summary`, and `create_order` against `https://learn-mcp-step-06.uf-firstmcp.workers.dev/mcp` (`claude.png`, `chatgpt.png`).
- **Telemetry (`cf o11y telemetry query`):** Completed successfully (`status: COMPLETED`) and returned `0` events because Workers Observability logging is not enabled in `cloudflare.config.ts`. Hyperdrive routing is verified through the Worker configuration (`HYPERDRIVE` binding, no `DATABASE_URL` secret), the `src/db.ts` implementation (`env.HYPERDRIVE.connectionString`), and successful production MCP tool calls.

## Reflection

- What I learned: Combining Hyperdrive (with query caching off), a `NOBYPASSRLS` connector role, `FORCE ROW LEVEL SECURITY`, and transaction-local `set_config` keeps multi-tenant data isolated even when pooled connections are reused.
- What was hard and how I got past it: Creating Hyperdrive without leaking credentials in CLI arguments or `npx` notices required using the Cloudflare API over HTTPS with hidden TTY input, and proving why Data Matrix alone misses a missing `WHERE org_id` filter required adding a static query-inspection test.
- What I will learn next on my own: Dedicated enterprise database routing and multi-tenant isolation strategies in Step 07.
