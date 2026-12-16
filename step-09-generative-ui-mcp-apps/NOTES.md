https://learn-mcp-step-09.uf-firstmcp.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

## Objectives & Architecture
Step 09 adds interactive, self-contained **MCP Apps** (`@modelcontextprotocol/ext-apps`) React widgets to the multi-tenant remote MCP server on Cloudflare Workers (`learn-mcp-step-09`), backed by Better Auth + Cloudflare D1, Workers KV, Hyperdrive + Neon PostgreSQL (`step-09` and `step-09-enterprise`) with forced Row-Level Security (RLS), Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions) + `pgvector`, and the shared Render Free Node.js relay service (`step-04-cimd-node-relay`).

- **Production Worker URL:** `https://learn-mcp-step-09.uf-firstmcp.workers.dev`
- **Production MCP Endpoint:** `https://learn-mcp-step-09.uf-firstmcp.workers.dev/mcp`
- **Active Deployed Version ID:** `8ea12f7d-0bd9-4808-9465-4cc4d47fb4b4`
- **Plan:** Cloudflare Workers Free plan

## MCP Apps & Tool/Resource Mapping

| Widget | Tool | Resource URI | Purpose |
| :--- | :--- | :--- | :--- |
| **OrdersTable** | `list_orders` | `ui://widgets/orders-table.html` | Paginated, filterable tenant order table with status badges, line items, and totals |
| **SalesChart** | `get_sales_summary` | `ui://widgets/sales-chart.html` | Aggregated revenue and order volume chart grouped by `month`, `product`, or `customer` |
| **OrderForm** | `open_order_form` | `ui://widgets/order-form.html` | Interactive catalog-backed order builder that submits orders via host-mediated `create_order` tool calls |

All three tools link their UI via `_meta.ui.resourceUri`, and all three resources are registered as self-contained single-file HTML bundles (`dist/widgets/*.html` via `vite-plugin-singlefile`) with `mimeType: "text/html;profile=mcp-app"` — requiring zero external script/CSS origins inside the MCP App sandbox.

### UI & Responsive Design
- Shared design system in `widgets/shared/theme.css`, `widgets/shared/ui.tsx`, and `widgets/shared/useMcpWidget.ts`.
- Host-provided light and dark themes supported cleanly via CSS variables and `useMcpWidget`, with responsive layouts for narrow and wide chat panes, accessible labels/keyboard navigation, and complete loading, empty, error, success, and populated states.

## Multi-Tenant & Infrastructure Configuration

| Component | Identifier / Details |
| :--- | :--- |
| **Shared Tenant (Axora)** | Org ID `6734d548-1ba1-4abd-9ee6-4875f2e925db`, admin `umarofficial0121@gmail.com`, tier `shared`, binding `HYPERDRIVE` |
| **Enterprise Tenant (Stockroom Enterprise)** | Org ID `b35d58ac-254f-488c-934d-a37b9eb2a7dd`, admin `enterprise@axora.com`, tier `enterprise`, binding `HYPERDRIVE_ENTERPRISE` |
| **Cloudflare D1 (`DB`)** | `learn-mcp-step-09-auth` (`084dbab4-455c-4de2-95a3-6d846b7ff48c`), migrations `initial.sql`, `0002_relay_nonces.sql`, `0003_tenants.sql` |
| **Cloudflare KV (`KV`)** | `learn-mcp-step-09-kv` (`667b085b080b41c99d502a5dbabf7161`) |
| **Neon Shared Branch** | `step-09` (`br-bitter-rice-bebjxdcs`), Hyperdrive `97d28724618342aba43a49d4da1ea35d` (`caching: {"disabled": true}`) |
| **Neon Enterprise Branch** | `step-09-enterprise` (`br-empty-paper-be151ey1`), Hyperdrive `997e3d03b1b049fdae2124f471c9f4a0` (`caching: {"disabled": true}`) |
| **Workers AI (`AI`)** | `@cf/baai/bge-m3` (`1,024`-dim `vector(1024)` + HNSW indexes on `policy_passages` and `products`) |
| **Render Relay & KDF Service** | `https://step-04-cimd-node-relay.onrender.com` — CIMD route `/v1/step-09/fetch` and KDF routes `/v1/step-09/kdf/hash`, `/v1/step-09/kdf/verify` |

## Cloudflare Free Plan Compatibility & Error 1102 Resolution
- **Issue:** During live browser OAuth login (`POST /api/auth/sign-in/email`), Better Auth's default pure-JS `scrypt` (`~154.49 ms` CPU) exceeded the Cloudflare Workers Free plan's `10 ms` per-request CPU limit, triggering **Cloudflare Error 1102** (`Worker exceeded resource limits`). Local `workerd` benchmarking also confirmed WebCrypto `PBKDF2-HMAC-SHA256` at `600,000` iterations takes `357.00 ms`, which also exceeds the `10 ms` limit.
- **Solution:** Offloaded password hashing and verification (`src/password-kdf.ts` and `src/auth.ts`) to the shared Render Free Node.js service (`step-04-auth/cimd-node-service/src/kdf.ts` and `src/server.ts`), using native `node:crypto.scrypt` with exact Better Auth `1.7.30` parameters (`N=16384, r=16, p=1, dkLen=64`, `NFKC` normalization) so existing D1 password hashes remained 100% compatible without migration.
- **Measured Worker CPU Time:** `workerd` benchmarking (`20` runs) measured **`avg = 0.15 ms`, `max = 1.00 ms`** Worker compute time for KDF offload signing/parsing — staying well below the `10 ms` Free plan limit.

## Security Controls
- **Worker-to-Render Authentication:** Dedicated `PASSWORD_KDF_HMAC_SECRET` / `PASSWORD_KDF_HMAC_SECRET_STEP_09` HMAC-SHA256 signing over canonical `${timestamp}\n${nonce}\n${correlationId}\nPOST\n${path}\n${sha256Hex(body)}`, `±30,000 ms` timestamp window, UUID v4 nonce + atomic D1 replay reservation (`/internal/production/relay-nonce`, fail-closed `503`).
- **Rate Limiting & Validation:** Sliding-window rate limiting and `MAX_IN_FLIGHT` concurrency cap on Render KDF routes (`429`), Better Auth `rateLimit` with `/sign-in/email` rule (`max: 10, window: 60`), strict JSON payload validation, and unknown-email dummy KDF hashing preserved for timing-attack protection.
- **Secrets & Tenant Isolation:** Secrets stored only in Cloudflare Worker Secrets (`BETTER_AUTH_SECRET`, `CIMD_RELAY_HMAC_SECRET`, `RELAY_NONCE_STORE_SECRET`, `PASSWORD_KDF_HMAC_SECRET`) and git-ignored `.env.step09`; never logged or exposed. Both Neon databases enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` with `NOBYPASSRLS` for `mcp_connector`, and every MCP tool (including widget-triggered `create_order`) re-checks the authenticated D1 membership and tenant tier on every request.

## Verification & Client Testing Results
- **Local Checks:**
  - `npm run typecheck`: PASS (`cf workers types && tsc && tsc -p widgets/tsconfig.json`)
  - `npm run build`: PASS (3 self-contained widget bundles in `dist/widgets/` + Vite Worker bundle)
  - `npm test`: PASS (**10 test files, 72/72 tests passed**, including `test/password-kdf.test.ts`, `test/widgets.test.ts`, `test/mcp.test.ts`, `test/auth.test.ts`, `test/tenancy/isolation.test.ts`)
  - Render Service (`step-04-auth/cimd-node-service`): `npm run typecheck` & `npm test` PASS (**39 passed, 0 failed, 1 skipped** `render.yaml` check)
  - Retrieval Eval (`node scripts/eval-retrieval.mjs`): `10/10` (`100.0%`) top-3, `2/2` (`100.0%`) abstentions (`threshold=0.55`)
- **Live Production Verification:**
  - OAuth metadata (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`) HTTP 200; unauthenticated `POST /mcp` HTTP 401.
  - Render `/v1/step-09/fetch` and `/v1/step-09/kdf/{hash,verify}` verified live (invalid HMAC rejected `401`, replay rejected `401`, valid signed requests `200`).
  - Both Shared (`umarofficial0121@gmail.com`) and Enterprise (`enterprise@axora.com`) accounts verified end-to-end across OAuth PKCE + CIMD, `list_orders`, `get_sales_summary`, `search_sales_policy`, `find_products`, `open_order_form`, `create_order`, all three `ui://widgets/*.html` resources, cross-tenant isolation, and zero Error 1102 on `sign-in/email`.
- **Manual Client Testing (Claude & ChatGPT):**
  - Connected `https://learn-mcp-step-09.uf-firstmcp.workers.dev/mcp` in both **Claude** and **ChatGPT** with real browser OAuth login.
  - All three MCP App widgets (**OrdersTable**, **SalesChart**, **OrderForm**) rendered and their interactive/host-mediated tool flows worked in both clients.
  - **Screenshots:** `step-09-generative-ui-mcp-apps/claude.png` and `step-09-generative-ui-mcp-apps/chatgpt.png`.

## Reflection
I learned how MCP Apps pair structured tool outputs with self-contained React UI bundles (`ui://` resources and `_meta.ui.resourceUri`) so Claude and ChatGPT can render interactive tables, charts, and host-mediated order forms inside the chat without exposing auth tokens to the widget.
The hardest part was diagnosing and fixing Cloudflare Error 1102 during browser sign-in, where Better Auth's pure-JS `scrypt` (`~154 ms`) exceeded the Workers Free plan's `10 ms` CPU limit; benchmarking `workerd` first prevented a weak PBKDF2 trade-off and led us to offload `scrypt` cleanly to the HMAC-authenticated Render Free Node.js helper (`0.15 ms` avg Worker CPU).
Next on my own, I will explore adding Skills over MCP (`step-10-skills-over-mcp`) and practice debugging real browser OAuth flows with Workers observability and CPU profiling from day one.
