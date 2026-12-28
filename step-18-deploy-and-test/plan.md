# Step 18 Production Setup Plan (`plan.md`)

Status: **Draft — awaiting approval before Phase 3 changes or any resource provisioning.**

---

## 1. Development, Staging & Production Architecture

Three isolated environments configured from a single `cloudflare.config.ts` using `cf` CLI modes (`--mode dev|staging|production`):

- **`dev` (local only):** `cf dev` with local D1, KV, Queues, Workflow, and SQLite Durable Object simulations, reading local gitignored `.dev.vars`. Never points at staging or production data.
- **`staging` (pre-release gate):** Deployed Worker on Cloudflare Free tier with dedicated staging D1, KV, Queues/DLQs, Workflow, Durable Object, Neon shared + enterprise branches, and staging secrets. Receives merges to `main` automatically after CI checks pass.
- **`production` (customer-facing):** Deployed Worker on Cloudflare Free tier with dedicated production D1, KV, Queues/DLQs, Workflow, Durable Object, Neon shared + enterprise branches, and production secrets. Receives only the exact `cf build` artifact promoted from staging after manual GitHub Environment approval.

---

## 2. Worker Names & `workers.dev` URLs

Approved decision: use Cloudflare `workers.dev` URLs (no custom domain purchase).

| Environment | Worker Name | Base URL | MCP Endpoint |
| --- | --- | --- | --- |
| `dev` | `learn-mcp-step-18-dev` (local) | `http://localhost:8787` | `http://localhost:8787/mcp` |
| `staging` | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev` | `https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp` |
| `production` | `learn-mcp-step-18` | `https://learn-mcp-step-18.fde-hackathon-second.workers.dev` | `https://learn-mcp-step-18.fde-hackathon-second.workers.dev/mcp` |

---

## 3. Cloudflare Resource Requirements (`second-account`)

Verified live usage on `second-account` (2026-12-28):

| Resource | Current Used | Free-Tier Limit / Status | Step 18 Staging Needs | Step 18 Production Needs | Total After Step 18 |
| --- | --- | --- | --- | --- | --- |
| **Workers** | 5 (`step-13`..`17`) | 100 | `learn-mcp-step-18-staging` | `learn-mcp-step-18` | **7 / 100** |
| **D1 Databases** | 5 (`step-13`..`17-auth`) | 10 | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` | **7 / 10** (3 slots left) |
| **KV Namespaces** | 5 (`step-13`..`17-kv`) | 1,000 | `learn-mcp-step-18-staging-kv` | `learn-mcp-step-18-kv` | **7 / 1,000** |
| **Queues & DLQs** | 16 (`step-13`..`17`) | **10,000 per account** on Workers Free (24h retention) | `learn-mcp-step-18-staging-order-imports` (+ `-dlq`), `learn-mcp-step-18-staging-events` (+ `-dlq`) | `learn-mcp-step-18-order-imports` (+ `-dlq`), `learn-mcp-step-18-events` (+ `-dlq`) | **24 / 10,000** (+8 new) |
| **Workflows** | Per-Worker exports | Free tier | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` | Isolated per Worker |
| **Durable Objects** | Per-Worker exports | SQLite DO on Free | `UserState` on staging Worker | `UserState` on prod Worker | Isolated per Worker |
| **Hyperdrive** | 0 | 0 used | Optional — current runtime uses pooled `-pooler.` Neon TLS secrets | Optional — current runtime uses pooled `-pooler.` Neon TLS secrets | 0 (unless explicitly added) |

**Result:** Cloudflare Workers (`7/100`), D1 (`7/10`, 3 slots left), KV (`7/1,000`), and Queues/DLQs (`24/10,000`, verified via Cloudflare docs `queues/platform/limits/`) all fit comfortably within Free-tier capacity with zero impact on Steps 13–17.

---

## 4. Neon Free-Tier Capacity & Two-Branch Strategy

Verified live via `neon api /projects/lucky-hill-53079127`, `neon api /users/me`, `neon api /organizations/org-morning-violet-08727865`, `neon projects list`, `neon branches list`, and Step 18 codebase inspection (2026-12-28):

- **Account plan:** `plan: "free"` (`owner.subscription_type: "free_v3"`).
- **Existing project count:** **12 projects** (verified via `neon projects list`). Numeric `projects_limit` is not exposed by `/organizations/{id}` and returns `0` on `/users/me`.
- **Project `lucky-hill-53079127` (`learn-mcp-step-14`):**
  - Actual API quota: **`branches_limit: 10`**
  - Currently used: **8 / 10** (`step-14`, `step-14-enterprise`, `step-15`, `step-15-enterprise`, `step-16`, `step-16-enterprise`, `step-17`, `step-17-enterprise`)
  - Available slots: **2 branches** — matches the required two-branch convention (`step-18` + `step-18-enterprise` = **10 / 10**).

### Codebase Design Findings (Raw `pg` + SQL Migrations, Not Drizzle)

Step 18 uses raw `pg` and SQL migration files (`db/migrations/001`–`015`), **not** Drizzle:
1. **Separate schemas (`staging.*` vs `production.*`) are NOT safe/feasible:** The codebase has **262 hardcoded `public.` references** across `src/` and `db/migrations/` (plus `staging.flat_sales`). Using non-`public` schemas would require rewriting every query and migration.
2. **Hardcoded branch-global role `mcp_connector`:** `db/migrations/005_connector_role.sql`, `006`, `007`, `008`, `009`, `011`, `013`, `014`, and `015` all grant/revoke permissions explicitly to the single branch-wide Postgres role **`mcp_connector`**. Because Postgres roles are **cluster/branch-scoped** (shared across every database on the same branch), reusing `mcp_connector` across two databases on one branch shares the same credentials.

### Option Analysis: Can Two Branches Alone Safely Isolate Staging & Production?

| Criterion | Two Branches, Four DBs (`neondb` + `neondb_staging` on `step-18` & `step-18-enterprise`) | **Recommended:** Two Prod Branches in `lucky-hill-53079127` + 1 Free Staging Neon Project |
| --- | --- | --- |
| Fits `lucky-hill-53079127` (`branches_limit: 10`) | Yes (`10 / 10`, 0 spare slots) | Yes (`10 / 10` prod; staging in separate Free project, pending Console check) |
| Data isolation (rows) | Yes, **only if** `mcp_connector_staging` & `mcp_connector_prod` roles are created separately with `REVOKE CONNECT` on the opposite DB | Yes — completely separate clusters/projects |
| Credential isolation | Requires custom post-migration role script (`mcp_connector_staging` vs `mcp_connector_prod`, disabling login on shared `mcp_connector`) | Yes — native per-project credentials, zero migration changes |
| Compute / lock / connection isolation | **No** — staging load/locks share prod's compute endpoint | Yes — separate compute endpoints |
| Point-in-time restore / reset isolation | **No** — branch restore rolls back **both** staging & prod | Yes — independent restore timelines |
| Migration owner blast radius | **No** — `neondb_owner` accesses both DBs on the branch | Yes — separate owner credentials per environment |
| Cost | `$0` | `$0` (if Neon Console permits 1 additional Free project beyond 12) |

### Recommended Final Architecture (Minimum Safe Free-Tier Resources)

1. **Production (follows the exact two-branch convention in `lucky-hill-53079127`):**
   - `step-18` (`9/10`) — production shared tenant database (`Axora`)
   - `step-18-enterprise` (`10/10`) — production enterprise tenant database (`Stockroom Enterprise`)
2. **Staging (minimum additional Free-tier resource for true operational isolation):**
   - **One new Free-tier Neon project** (`learn-mcp-step-18-staging`) with two branches: `staging-shared` and `staging-enterprise`.
   - Confirm in Neon Console that creating project #13 on `free` is allowed before Phase 4 provisioning.
3. **Fallback if a new Free Neon project is blocked:**
   - Use **two branches (`step-18`, `step-18-enterprise`) with two databases per branch** (`neondb` for production, `neondb_staging` for staging), **plus** mandatory post-migration bootstrap creating `mcp_connector_prod` and `mcp_connector_staging` (`NOBYPASSRLS`, `NOSUPERUSER`, `NOINHERIT`, `REVOKE CONNECT` on the opposite DB, and `NOLOGIN` on the shared `mcp_connector` role). Explicitly document shared compute, storage, and restore-timeline risk as an accepted Free-tier limitation.
4. **Always use `--pooled` (`-pooler.`) Neon TLS endpoints** for `SHARED_DATABASE_URL` and `ENTERPRISE_DATABASE_URL` (enforced by `src/db.ts`).

---

## 5. Isolated Render Staging Relay Design (No Step 04 Edits Yet)

Current state (read-only verified): `step-04-cimd-node-relay` (`step-04-auth/cimd-node-service/src/server.ts:725-772`) loops `step = 5..22` dynamically, registering **one** set of routes per step number:
- `/v1/step-18/fetch`
- `/v1/step-18/kdf/hash`
- `/v1/step-18/kdf/verify`
- Single nonce callback URL: `CIMD_RELAY_NONCE_URL_STEP_18`

**Gap:** Because staging (`learn-mcp-step-18-staging`) and production (`learn-mcp-step-18`) have different Worker hostnames and must have **separate secrets**, a single `STEP_18` env-var set cannot isolate both environments.

**Proposed design (requires explicit approval before editing `step-04-auth/cimd-node-service/`):**
1. **Production** uses existing dynamic Step 18 env vars:
   - `CIMD_RELAY_HMAC_SECRET_STEP_18`
   - `CIMD_RELAY_NONCE_URL_STEP_18` = `https://learn-mcp-step-18.fde-hackathon-second.workers.dev/internal/production/relay-nonce`
   - `CIMD_RELAY_NONCE_SECRET_STEP_18`
   - `PASSWORD_KDF_HMAC_SECRET_STEP_18`
2. **Staging** uses an isolated opt-in suffix route group (additive change, zero impact on Steps 05–22) **and the non-production nonce path enforced by `src/relay-nonce.ts:3-4,17-21`**:
   - Routes: `/v1/step-18-staging/fetch`, `/v1/step-18-staging/kdf/hash`, `/v1/step-18-staging/kdf/verify`
   - Staging Worker `ENVIRONMENT`: `"staging"` (any value `!== "production"` selects `/internal/nonproduction/relay-nonce`; `/internal/production/relay-nonce` returns `404` on non-production Workers!)
   - Env vars: `CIMD_RELAY_HMAC_SECRET_STEP_18_STAGING`, `CIMD_RELAY_NONCE_URL_STEP_18_STAGING` (`https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/internal/nonproduction/relay-nonce`), `CIMD_RELAY_NONCE_SECRET_STEP_18_STAGING`, `PASSWORD_KDF_HMAC_SECRET_STEP_18_STAGING`
3. *No changes are made to `step-04-auth/cimd-node-service/` or Render until you explicitly approve Phase 4.*

---

## 6. Separate Secrets & Database URLs Per Environment

Every environment holds completely independent secret values (names only — never committed):

| Secret Name | `dev` (`.dev.vars`) | `staging` (Worker secret) | `production` (Worker secret) |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Local random 32B | Unique staging 32B | Unique production 32B |
| `REQUEST_STATE_SECRET` | Local random 32B | Unique staging 32B | Unique production 32B |
| `MIGRATION_SECRET` | Local random 32B | Unique staging 32B | Unique production 32B |
| `CIMD_RELAY_HMAC_SECRET` | Local random 32B | Matches `STEP_18_STAGING` | Matches `STEP_18` |
| `RELAY_NONCE_STORE_SECRET` | Local random 32B | Matches `STEP_18_STAGING` | Matches `STEP_18` |
| `PASSWORD_KDF_HMAC_SECRET` | Local random 32B | Matches `STEP_18_STAGING` | Matches `STEP_18` |
| `SHARED_DATABASE_URL` | Local / test branch | Staging shared (`-pooler.`) | Prod shared (`-pooler.`) |
| `ENTERPRISE_DATABASE_URL` | Local / test branch | Staging enterprise (`-pooler.`) | Prod enterprise (`-pooler.`) |

---

## 7. GitHub Actions CI/CD Workflow (`.github/workflows/step-18-ci.yml`)

Installed at repository root in Phase 5 (keeping `.github/workflows/step-17-ci.yml` untouched).

**Critical `cf@1.1.0` build-once caveat (verified from `worker.config.json` and `cf build` / `cf deploy --help`):**
`cf build --mode <mode>` compiles the JS/widget bundle **and** bakes that single mode's `worker.config.json` (`name`, `env.DB.id`, `env.KV.id`, `env.BETTER_AUTH_URL`, queues, workflow, `ENVIRONMENT`) into `.cloudflare/output/v1/workers/default/`. Because `cf deploy --prebuilt` deploys existing Build Output Specification files without rebuilding, a single staging `cf build --mode staging` output **must not** be deployed verbatim to production.

Instead, CI must build mode-specific outputs from the **exact same commit SHA** (or verify in Phase 3 whether `cf deploy --mode production --prebuilt` regenerates `worker.config.json` while keeping the compiled JS bundle unchanged):

1. **`verify` job (every push & PR touching `step-18-deploy-and-test/**`):**
   - `npm ci`
   - `npm run check:architecture`
   - `npm run test:arch`
   - `npm run typecheck`
   - `npm run build:widgets`
   - `cf build --mode staging` and `cf build --mode production` (from the exact same commit SHA, uploaded as separate named artifacts: `build-staging` and `build-production`)
   - `npm test` (Workers runtime + cross-tenant isolation tests)
   - `npm run evals -- --validate-only` (**dataset schema validation only — not a live model eval**)
2. **`deploy-staging` job (merges/pushes to `main` only, `needs: verify`):**
   - Downloads `build-staging` artifact
   - Runs `cf deploy --mode staging --prebuilt`
   - Runs automated smoke test against staging `/mcp`
3. **`eval-staging` job (`needs: deploy-staging`):**
   - Runs the **upgraded live staging eval** (see Section 8 below) against staging `/mcp` (requiring `GEMINI_API_KEY` CI secret and `GEMINI_MODEL`, defaulting to `gemini-3.5-flash-lite`)
   - Fails and blocks production if pass rate drops below baseline
4. **`deploy-production` job (`needs: eval-staging`, `environment: production`):**
   - Requires manual human reviewer approval in GitHub Environments
   - Downloads `build-production` artifact (built from the **exact same commit SHA** in `verify`)
   - Runs `cf deploy --mode production --prebuilt`
   - Runs post-deploy authenticated read smoke test

---

## 8. Automated Testing & Staging Evaluation Gates

- All 22 Vitest files (152 tests), 7 architecture rules, 7 checker tests, `typecheck`, and both mode builds must exit `0`.
- Cross-tenant isolation suite runs in CI on every push and against staging before production approval.
- **Current `scripts/evals.mjs` gap (verified):**
  - Stages 1–2 (`--validate-only`): **dataset validation only** (checks `prompts.json` schema, `TOOL_SCOPES` names, widget map).
  - Stage 3 (`runModelChoiceEval`, `scripts/evals.mjs:126-152`): calls `https://api.anthropic.com/v1/messages` with **hardcoded stub descriptions** (`description: "MCP tool ${name}"`, `input_schema: { type: "object", additionalProperties: true }`). It does **not** fetch live `tools/list` from staging or execute any tool via the MCP connector.
  - **Required before Phase 5 CI eval gate:** Extend `scripts/evals.mjs` to (a) fetch real `tools/list` definitions from the staging Worker URL for choice-only eval, and (b) optionally run read-only prompts against staging via the Claude API MCP connector, with a `--min-pass-rate` threshold that exits nonzero when the pass rate drops. Until that upgrade is complete, label CI Stage 1–2 accurately as **dataset validation**, not live evaluation.
- Level 3 (browser verification) and Level 4 (business oracle comparison) are rerun on staging and recorded in `VERIFICATION.md` for the exact release commit.

---

## 9. Manual Production Approval (GitHub Environment)

- Configure GitHub Environment named `production` with **Required reviewers** enabled (you).
- Agents and CI automation stop at the production gate; production never updates without your explicit approval for that specific commit/build.

---

## 10. Gradual Rollout Strategy

- Use Cloudflare Workers versioned deployments:
  1. Upload new production version (`cf versions upload`).
  2. Route a small canary percentage (e.g., 10% → 50% → 100%) via `cf versions deploy` while watching Workers Logs (`mcp.tool.call`, error rate, latency, `neon.forTenant` duration).
  3. Promote to 100% only after clean canary metrics and smoke checks.

---

## 11. Rollback & Recovery Procedures

- **Immediate rollback (stateless Worker code/config):** Run Cloudflare rollback to the previous known-good version ID (`cf rollback` / dashboard instant rollback). Takes effect globally within seconds.
- **Database safety:** Use expand/contract (additive-first) migrations so the previous Worker version continues working on the new schema for rollback safety. Never drop a column in the same release that stops reading it.
- **Practice rollback (Phase 7):** Deploy a harmless version bump on staging/production, verify the new version ID, roll back to the previous version ID, verify traffic returns cleanly, and record exact version IDs and timestamps in `NOTES.md`.

---

## 12. Security & Secret-Management Practices

- Zero secrets in Git, `cloudflare.config.ts`, `plan.md`, `NOTES.md`, or CI logs.
- Least-privilege per-environment secrets; rotate using the procedure in `SECURITY.md`.
- Preserve `redactQueryString: true` in Workers observability and `redactSecrets` / `sanitizeAuditMetadata` in `src/observability.ts`.
- Dedicated eval-only `GEMINI_API_KEY` key in GitHub Secrets with `GEMINI_MODEL` defaulting to `gemini-3.5-flash-lite` (never a personal or live-product key).

---

## 13. Risks, Costs & Free-Tier Limitations

- **Cost:** `$0` — Cloudflare Workers Free, D1 Free, KV Free, Neon Free, Render Free (service sleeps when idle; cold starts may cause initial OAuth latency).
- **Neon project/branch limit:** `lucky-hill-53079127` has `branches_limit: 10` (8 used). Must use Option A (new Free Neon project) or free slots before provisioning.
- **Local TCP 5432 block:** Local `pg` migrations timed out (`ETIMEDOUT`) in Steps 16 & 17; run Neon schema migrations via Neon Console SQL Editor or from a reachable runner if still blocked.
- **OAuth token audience:** Switching Worker URLs (`staging` vs `production`, or future custom domain) invalidates existing tokens; users must reconnect per origin.
- **Step 17 carry-over eval gaps:** `eval-08`/`eval-15` (product search retrieval), `eval-10` (missing `CUST-001`/`PROD-001` fixtures), `eval-26` (ambiguous `deliveryMode` clarification).
