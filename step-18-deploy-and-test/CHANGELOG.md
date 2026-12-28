# Changelog — Step 18 (`learn-mcp-step-18`)

All notable changes to this step are documented here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added (Local / Staging Completed)
- Mode-aware `cloudflare.config.ts` supporting isolated `dev` (`--local`), `staging`, and `production` environments with distinct Worker names, D1 databases, KV namespaces, Queues/DLQs, Workflows, and `workers.dev` URLs.
- Provisioned independent Cloudflare Free-tier staging and production resources (D1, KV, 4 Queues/DLQs each) and applied ordered D1 migrations (`initial.sql` → `0002_relay_nonces.sql` → `0003_tenants.sql`).
- Provisioned staging Neon Free project (`wild-hill-20590881`: `staging-shared`, `staging-enterprise`) with migrations `001`–`015`, distinct `mcp_connector` credentials, seeded orgs, and deterministic policy/product embeddings.
- Created production Neon branches (`step-18`, `step-18-enterprise` in `lucky-hill-53079127`) inheriting migrations `001`–`015` from Step 17.
- Deployed staging Worker `learn-mcp-step-18-staging` (`e27c0a82-0c8a-4f4f-8c36-ed08c0687203`) with 8 distinct secrets; smoke checks verified.
- Extended `src/password-kdf.ts` and `src/cimd-client.ts` allowlists for `/v1/step-18-staging/{kdf,fetch}`.
- Parameterized `scripts/provision-admins.mjs` and `scripts/verify-live.mjs` by `--env staging|production` (defaulting safely to `staging`).
- Upgraded `scripts/evals.mjs` to use Google Gemini API (`GEMINI_API_KEY`, `GEMINI_MODEL` defaulting to `gemini-3.5-flash-lite`), fetch live staging MCP tool definitions via Streamable HTTP `tools/list` (SSE `id` matching + `nextCursor` pagination), enforce positive pass-rate / baseline regression gates (nonzero exit on failure), preserve `--validate-only`, and report under Step 18.
- Added `.github/workflows/step-18-ci.yml` with `verify`, independent `build-staging` and `build-production` jobs from the same commit SHA, pre-deploy target guards on both `deploy-staging` and `deploy-production`, `staging-eval-gate` requiring `GEMINI_API_KEY` and `MCP_EVAL_BEARER_TOKEN`, and manually approved `deploy-production`.
- Added local readiness templates: `REVIEW.md`, `RELEASE.md`, `CROSS-CLIENT-TEST-PLAN.md`, `verification/oracle.md`, and `VERIFICATION.md`.

### Changed (Local, Unpushed)
- Updated `step-04-auth/cimd-node-service/src/server.ts` and `test/kdf.node-test.mjs` with additive `STEP_18_STAGING` fetch and KDF routes (41/41 tests passing; existing Step 13–17 routes preserved).

### Pending
- Push Step 04 changes, configure Render `STEP_18_STAGING` env vars, and trigger manual Render redeploy.
- Run staging admin provisioning, full live cross-tenant verification, live Stage 3 eval gate, Level 3 browser check, and Level 4 oracle comparison.
- Human approval of `REVIEW.md`.
- Production secrets upload, production policy embeddings decision (`policy_passages = 0`), production deployment, practice rollback, cross-client manual testing (`claude.png`, `chatgpt.png`), and `NOTES.md` finalization.
