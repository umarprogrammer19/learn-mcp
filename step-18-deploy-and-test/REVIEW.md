# Release Review Rules — Step 18

> **Status:** DRAFT — Pending explicit human approval before any production deployment.

Every production release candidate for `learn-mcp-step-18` must be reviewed against these rules before approving the GitHub `production` environment gate.

## Severity Definitions

| Severity | Meaning | Release Impact |
| --- | --- | --- |
| **blocking** | Violates tenant isolation, secrets hygiene, approved plan scope, architecture boundaries, or leaves a required check unresolved | **Blocks production deploy** — must be fixed and re-verified before approval |
| **important** | Weakens observability, rollback safety, documentation accuracy, or UX without an active security breach | Must be fixed or explicitly deferred by the human approver with a written reason |
| **minor** | Non-functional wording, formatting, or cleanup improvement | Optional; may follow in a subsequent commit |

## Mandatory Review Checklist

### 1. Plan Conformance
- [ ] Release matches the approved [plan.md](plan.md) with no unapproved scope changes.
- [ ] Any departure from `plan.md` is explained in writing and approved before proceeding.
- [ ] Previous steps (`step-01-*` through `step-17-*`) are untouched except explicitly approved additive Step 04 relay changes.

### 2. Tenant Isolation, Permissions & Secrets
- [ ] Staging and production use distinct Worker names, D1 databases, KV namespaces, Queues/DLQs, Workflows, Neon databases, and secrets.
- [ ] No secret, password, connection string, or bearer token is committed in code, logs, or docs (`.dev.vars.example` contains placeholders only).
- [ ] Every registered tool enforces its least-privilege OAuth scope via `requireScopes` and live D1 membership/role checks.
- [ ] Consequential tools (`clear_draft`, `approve_report`, `update_company_settings`, `remove_member`, `unsubscribe_from_events`) enforce explicit confirmation with sealed `requestState`.
- [ ] Cross-tenant suite passed against **staging** for the release commit (not just local mocks).

### 3. Architecture Rules ([ARCHITECTURE.md](ARCHITECTURE.md))
- [ ] `npm run check:architecture` and `npm run test:arch` pass (0 violations).
- [ ] Only `src/db.ts` imports `pg` and calls `set_config('app.tenant_id', ...)`.
- [ ] Only `src/user-state.ts` calls `idFromName`.
- [ ] `widgets/` has zero server, database, or auth imports.
- [ ] No tool input schema accepts `orgId` or `userId`.

### 4. Tool Schemas, Descriptions & Annotations
- [ ] All 32 registered tools match `TOOL_SCOPES` in `src/security.ts`.
- [ ] Zod 4 input schemas enforce strict bounds and reject unknown keys.
- [ ] Descriptions clearly state behavior, permissions, and confirmation requirements (no misleading hints that skew model tool selection).
- [ ] Read-only vs. mutating tool annotations remain accurate.

### 5. Verification & CI Evidence
- [ ] CI `verify`, `build-staging`, `build-production`, `deploy-staging`, and `staging-eval-gate` all passed for the **exact commit SHA** being promoted.
- [ ] Production artifact was built independently with `npm run build:production` from the same commit SHA (never promoting a staging `worker.config.json`).
- [ ] [VERIFICATION.md](VERIFICATION.md) matches the release commit SHA, including Level 3 browser check and Level 4 [oracle comparison](verification/oracle.md) rerun on staging.
- [ ] Practice rollback completed and recorded in [RELEASE.md](RELEASE.md).

## Current Release Review Record

- **Release commit SHA:** `PENDING (uncommitted local workspace)`
- **Reviewer:** `PENDING`
- **Human approval of `REVIEW.md`:** `PENDING`
- **Findings:** `PENDING — run full review after staging live verification completes`
