# Release Checklist & Rollback Runbook — Step 18

> **Status:** Local readiness complete; **staging full live verification and production deployment are PENDING.**

## 1. Versioning & Changelog
- [x] `package.json` versioned (`0.1.0`) and `CHANGELOG.md` initialized.
- [ ] Record final release commit SHA and Git tag `step-18-done` once verified.
- [ ] Update `CHANGELOG.md` from `[Unreleased]` to the released version/date.

## 2. Pre-Release Gates (Must Pass Before Production Approval)

### Local / CI Checks
- [x] `npm run check:architecture` (7/7 rules) — completed locally.
- [x] `npm run test:arch` (7/7 tests) — completed locally.
- [x] `npm run typecheck` — completed locally.
- [x] `npm run build:staging` & `npm run build:production` — completed locally (independent `worker.config.json` verified).
- [x] `npm test` (22/22 files, 152/152 tests) — completed locally.
- [x] `npm run evals -- --validate-only` (Stage 1 & 2: 30/30) — completed locally.
- [ ] GitHub Actions CI run passing on the release commit (`verify`, `build-staging`, `build-production`).

### Staging Environment Verification
- [x] Staging Worker deployed (`https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp`, version `e27c0a82-0c8a-4f4f-8c36-ed08c0687203`).
- [x] Unauthenticated staging smoke checks passed (`401` on `/mcp`, `200` on OAuth metadata, `404` on `/internal/production/relay-nonce`).
- [ ] **BLOCKED (manual Render deploy):** Push Step 04 additive relay changes, add the 4 `STEP_18_STAGING` env vars, redeploy Render manually.
- [ ] Staging admin provisioning (`scripts/provision-admins.mjs --env staging`).
- [ ] Full staging live + cross-tenant suite (`scripts/verify-live.mjs --env staging`).
- [ ] Staging live Stage 3 eval gate (`npm run evals -- --mcp-url https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp`).
- [ ] Level 3 browser check + Level 4 business oracle rerun on staging; [VERIFICATION.md](VERIFICATION.md) updated for the release commit.
- [ ] [REVIEW.md](REVIEW.md) approved by human reviewer with zero `blocking` findings.

## 3. Gradual Rollout Plan (Cloudflare Workers Versions)
1. **Upload production version** after GitHub `production` environment approval (never promote staging's `worker.config.json`).
2. **Smoke check immediately** (< 1 minute after deploy):
   - Confirm `POST /mcp` returns `401` with production `WWW-Authenticate` metadata.
   - Authenticate as a test user, call `tools/list`, and run one read-only tool (`get_company_settings`).
3. **Gradual traffic shift (recommended for paying clients):**
   - Start at `10%` of traffic (if supported via `cf` version deployments), watch logs/traces for 15 minutes.
   - Increase to `50%`, verify error rate and latency, then promote to `100%`.
   - Record the previous known-good version ID before shifting traffic.

## 4. Rollback Procedure
- **Trigger:** Elevated HTTP `5xx` rate, auth/tenant-isolation error, broken tool call, eval regression, or wrong business figure reported by a user.
- **Step 1 — Code rollback (seconds, preserves data):**
  - Check deployed versions: `./node_modules/.bin/cf workers versions list --profile second-account`
  - Roll back `learn-mcp-step-18` to the previous known-good version ID via Cloudflare Dashboard (**Workers & Pages → `learn-mcp-step-18` → Deployments → Rollback**) or `cf` rollback command.
  - **Do NOT roll back Neon data** unless a migration explicitly corrupted data (rolling back the DB loses orders created after the release).
- **Step 2 — Database compatibility rule:**
  - Keep additive/expand-and-contract migrations so the previous Worker version runs cleanly on the current schema for at least one release cycle.
- **Step 3 — Verify rollback:**
  - Confirm `POST /mcp` returns `401` with production metadata, sign in as a test user, and run one read-only call (`list_orders` or `get_company_settings`).
- **Step 4 — Communicate & follow up:**
  - Notify affected clients if any write operation returned bad results, fix forward via a new PR/commit through staging, and add a regression test/eval case before re-releasing.

## 5. Logs & Traces to Watch After Each Release ([OBSERVABILITY.md](OBSERVABILITY.md))
- **Error rate & HTTP status codes:** `401`/`403` spikes (auth/scope regressions), `429` spikes (rate-limit misconfig), `5xx` (unhandled exceptions / DB connectivity).
- **Structured log events:** `auth.denied`, `tool.error`, `queue.unknown`, `cimd_relay_response_received` (`relayAuthAccepted: false`).
- **Correlation:** Confirm `traceId`, `requestId` (independent UUID), and `cfRay` appear on request/tool/DB logs with zero leaked secrets or tokens.
- **Async paths:** Monitor `ORDER_IMPORTS_QUEUE` / DLQ and `EVENTS_QUEUE` / DLQ depth and `SALES_REPORT_WORKFLOW` run failures.
- **Latency & CPU:** Verify Worker startup and per-request CPU stay well under Cloudflare Free limits.

## 6. Practice Rollback Record
- **Status:** `PENDING — execute after first approved production deployment`
- **Previous version ID:** `PENDING`
- **Target rollback test version ID:** `PENDING`
- **Rollback timestamp (UTC):** `PENDING`
- **Post-rollback smoke check result:** `PENDING`
- **Re-promote timestamp & result:** `PENDING`
