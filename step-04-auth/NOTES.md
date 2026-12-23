Live server: https://learn-mcp-step-04-cimd-test.uf-firstmcp.workers.dev/mcp

# Step 04 notes: Adding Authorization with Better Auth and D1

Defence video: https://youtu.be/8QOxufv1aRU
Screenshots in `step-04-auth/`: `claude.png`, `claude1.png`, `claude2.png`, `chatgpt.png`

## Endpoints & Environments

- **Active verified non-production Worker (`wrangler.nonproduction.jsonc`):** `learn-mcp-step-04-cimd-test` — MCP endpoint `https://learn-mcp-step-04-cimd-test.uf-firstmcp.workers.dev/mcp` (`ENVIRONMENT=development`, D1 `learn-mcp-step-04-cimd-test-auth`, KV `dff38174c1b84fc287e0e72fe11bf66d`, CIMD relay `/v1/nonproduction/fetch`).
- **Configured production Worker (`wrangler.jsonc`):** `learn-mcp-step-04` — configured MCP endpoint `https://learn-mcp-step-04.uf-firstmcp.workers.dev/mcp` (`ENVIRONMENT=production`, D1 `learn-mcp-step-04-auth`, KV `e1e600f85b7b403c8e42545d630f4e42`, CIMD relay `/v1/fetch`). **Production status: `Not verified`** (D1 schema `initial.sql` + `0002_relay_nonces.sql` applied with `user_count = 0`; production secrets, `npm run deploy`, and live production MCP/OAuth checks remain unexecuted).

## What I built and how to run it

- Protected the remote MCP server at `/mcp` using Better Auth (`better-auth` `1.7.30`, `@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, and `organization()`) backed by Cloudflare D1 (`DB`) for auth data and Workers KV (`NOTES`) for notes.
- Enforced per-user and per-company isolation: every KV note key is prefixed with `org:<orgId>:user:<userId>:note:<noteId>` derived only from the verified token and re-checked against D1 membership/role on every call (`src/tenant.ts`, `src/server.ts`), plus an admin-only `list_company_members` tool.
- Added a signed Node.js CIMD relay (`cimd-node-service/` on Render Free) using `@better-auth/cimd/node` for DNS validation, IP pinning, TLS hostname verification, and `redirect: "manual"`, with environment-separated routes (`/v1/fetch` for production, `/v1/nonproduction/fetch` for non-production) and fail-closed, D1-backed atomic nonce reservation (`migrations/0002_relay_nonces.sql`, `src/relay-nonce.ts`).
- Local commands (from `step-04-auth/`):
  - `npm run typecheck && npm test`
  - `XDG_CONFIG_HOME=/tmp npm run test:e2e:local`
  - `cd cimd-node-service && npm run build && npm run typecheck && npm test`

## Verification status

- **Local automated suites (2026-12-15):** Worker `npm run typecheck` and `npm test` **106/106 passed**; actual Worker local E2E `npm run test:e2e:local` **2/2 passed**; relay suite **33 passed, 1 skipped** (`render.yaml` absent in worktree), **0 failed**; redirect-envelope unit suite **9/9 passed**.

## Reflection

- What I learned: I learned how MCP OAuth 2.1 works end to end with Better Auth and D1, and why user and company identity must come from the verified token on every request instead of tool arguments.
- What was hard and how I got past it: Getting CIMD metadata fetching to work reliably through a separate Node relay and fixing header-limit and replay-protection gaps took patience, and I worked through it by isolating the relay routes, adding D1-backed atomic nonce checks, and verifying each piece with local and remote tests.
- What I will learn next on my own: Next, I want to learn how to model business data cleanly in Neon Postgres and enforce row-level security for multi-tenant apps in Steps 5 and 6.
