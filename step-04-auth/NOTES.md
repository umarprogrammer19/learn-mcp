Live server: https://learn-mcp-step-04-cimd-test.uf-firstmcp.workers.dev/mcp

# Step 04 notes: Adding Authorization with Better Auth and D1

Defence video: https://youtu.be/8QOxufv1aRU
Screenshots in `step-04-auth/`: `claude.png`, `claude1.png`, `claude2.png`, `chatgpt.png` (ready to commit)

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
- **Remote non-production checks (2026-12-15, Worker `9043f73f-32b6-476c-9835-13c2bb8fb66c`, Render `c24683f`):**
  - Render `/health` returned `200 ok`; `/mcp` returned `401` with `WWW-Authenticate` protected-resource metadata; `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server` returned `200`.
  - Unauthenticated relay `POST` returned `401`; unauthenticated `/internal/nonproduction/relay-nonce` returned `403`; cross-environment `/internal/production/relay-nonce` returned `404`.
  - `npm run test:relay:nonproduction` passed (`OAuth redirect envelope validated (HTTP 200, /login).`), and `relay_nonces` in remote `learn-mcp-step-04-cimd-test-auth` recorded `nonce_count = 1`.
  - Real Claude and ChatGPT connections and same-tenant shared-note access on the non-production endpoint were verified by the operator (screenshots saved in `step-04-auth/`).
- **Still unverified remotely / out of scope for this submission:**
  - Remote refresh-token exchange followed by a fresh authenticated MCP tool call (tested locally only).
  - Remote negative cross-tenant isolation between two distinct disposable tenants (tested locally only).
  - Production Worker `learn-mcp-step-04` (`wrangler.jsonc`): D1 schema (`initial.sql` + `0002_relay_nonces.sql`) is applied (`user_count = 0`), but production secrets and deployment remain unexecuted.
  - Optional SSO (`@better-auth/sso`, Prompt 9): not implemented (optional in README).

## Reflection

- What I learned: I learned how MCP OAuth 2.1 works end to end with Better Auth and D1, and why user and company identity must come from the verified token on every request instead of tool arguments.
- What was hard and how I got past it: Getting CIMD metadata fetching to work reliably through a separate Node relay and fixing header-limit and replay-protection gaps took patience, and I worked through it by isolating the relay routes, adding D1-backed atomic nonce checks, and verifying each piece with local and remote tests.
- What I will learn next on my own: Next, I want to learn how to model business data cleanly in Neon Postgres and enforce row-level security for multi-tenant apps in Steps 5 and 6.
