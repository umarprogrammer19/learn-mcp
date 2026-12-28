# Verification: Step 18 (`learn-mcp-step-18`), TEMPLATE, commit `PENDING`

> **Status:** TEMPLATE ONLY — update this file for the **exact commit SHA** being released after staging Render redeploy, live staging verification, Level 3 browser checks, and Level 4 business oracle checks are completed.

| Level | What runs | Result | Evidence |
| --- | --- | --- | --- |
| **1. Source code** | `check:architecture`, `test:arch`, `typecheck`, independent `build:staging` + `build:production` | `LOCAL PASS (CI PENDING)` | Local run completed in Track A; CI run link `PENDING` |
| **2. Automated tests** | Workers runtime suite (`npm test`: 22/22 files, 152/152 tests), deterministic eval dataset check (30/30), live staging cross-tenant suite + Stage 3 eval gate | `PARTIAL (local PASS; live staging PENDING)` | `evals/latest-summary.md`; CI + staging `verify-live.mjs` `PENDING` |
| **3. Browser (staging)** | Real browser check against deployed staging widgets as test users (no agent-typed passwords) — tool choice & method to record here | `PENDING` | Browser screenshots & console/network notes `PENDING` |
| **4. Domain (business oracle)** | Independent SQL oracle comparison on `staging-shared` / `staging-enterprise` (money exact to the cent, top-N, date edge, empty result, cross-tenant refusal) | `PENDING` | [verification/oracle.md](verification/oracle.md) (values currently `UNVERIFIED`) |

## What failed and what I changed
- `PENDING` — record every failure discovered during staging verification, browser testing, eval gating, or oracle comparison, and link the fix and rerun result.

## What this does not prove
- **Not yet executed:** Live staging OAuth/admin/cross-tenant verification (blocked on manual Step 04 push + Render `STEP_18_STAGING` redeploy).
- **Not yet executed:** Live Stage 3 Gemini API eval gate (`gemini-3.5-flash-lite`) against staging `tools/list`.
- **Not yet executed:** Level 3 browser verification, Level 4 oracle execution, and manual cross-client checks in `claude.ai`, Claude Desktop, and ChatGPT.
- **Not yet executed:** Production Worker deployment, production `policy_passages` seeding (currently `0` rows on `step-18` / `step-18-enterprise`), and practice rollback.
- **Environment limits:** Staging uses `EMBEDDING_MODE=deterministic` rather than live Workers AI `bge-m3` embeddings; load/scale performance under real paying-customer traffic is not tested.
