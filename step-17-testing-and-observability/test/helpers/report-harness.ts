import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Client as PgClient } from "pg";
import type { TenantClientFactory } from "../../src/db";
import type { TenantContext, TenantTier } from "../../src/tenant";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  REPORT_APPROVAL_TIMEOUT,
  REPORT_CONFIRM_EVENT_TYPE,
  REPORT_CONFIRMATION_TIMEOUT,
  type ReportApprovalEvent,
  type ReportConfirmEvent,
  type ReportRequestPlan,
  type SalesReportParams,
  type SalesReportSummary,
} from "../../src/workflows/sales-report";

/**
 * Shared test harness for the sales-report Workflow and the Tasks layer.
 *
 * The real `forTenant` opens a Postgres connection through Hyperdrive; in the
 * Workers test runtime there is no server to connect to, so every test injects
 * a `TenantClientFactory` that answers the handful of SQL statements the report
 * code runs from an in-memory map. This mirrors the row-level-security contract:
 * the fake enforces `app.tenant_id` on every statement.
 */

export interface StoredReportJson {
  plan: ReportRequestPlan | null;
  summary: SalesReportSummary | null;
}

export interface ReportRecord {
  run_id: string;
  org_id: string;
  starter_user_id: string;
  approver_user_id: string | null;
  report_year: number;
  status: string;
  current_step: string;
  summary_json: StoredReportJson | SalesReportSummary | null;
  refusal_reason: string | null;
  error_message: string | null;
  published_at: string | null;
}

export interface FakeOrderRow {
  org_id: string;
  order_id: string;
  line_no?: number;
  order_month: string;
  order_year: number;
  customer_id: string;
  customer_name: string;
  product_id: string;
  product_name: string;
  quantity: number;
  unit_cents: number;
}

export async function seedAuthUser(opts: {
  orgId: string;
  name: string;
  slug: string;
  tier: TenantTier;
  userId: string;
  email: string;
  role: "admin" | "member";
}) {
  const now = new Date().toISOString();
  const binding = opts.tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
  await env.DB.prepare(
    `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?)`,
  )
    .bind(opts.userId, opts.email, opts.email, now, now)
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(opts.orgId, opts.name, opts.slug, now)
    .run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(`mem-${opts.orgId}-${opts.userId}`, opts.orgId, opts.userId, opts.role, now)
    .run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?)`,
  )
    .bind(opts.orgId, opts.tier, binding, now, now)
    .run();
}

export function createFakeWorkflowReportStore(orders: FakeOrderRow[]) {
  const reports = new Map<string, ReportRecord>();
  const connectedUrls: string[] = [];

  const factory: TenantClientFactory = (connectionString: string) => {
    let activeTenant: string | null = null;
    return {
      on: () => {},
      connect: async () => {
        connectedUrls.push(connectionString);
      },
      end: async () => {},
      query: async (sql: string, params: unknown[] = []) => {
        const trimmed = sql.trim();
        if (trimmed === "BEGIN" || trimmed === "COMMIT" || trimmed === "ROLLBACK") {
          return { rows: [] };
        }
        if (trimmed.includes("set_config('app.tenant_id'")) {
          activeTenant = String(params[0] ?? "");
          return { rows: [] };
        }
        if (!activeTenant) {
          throw new Error("RLS violation: app.tenant_id is not set");
        }

        if (trimmed.includes("INSERT INTO public.reports")) {
          const [runId, orgId, starterUserId, reportYear] = params as [string, string, string, number];
          if (orgId !== activeTenant) throw new Error("RLS violation on reports INSERT");
          const isQueued = trimmed.includes("'queued'");
          const storedPlan =
            isQueued && params[4] ? (JSON.parse(String(params[4])) as StoredReportJson) : null;
          if (!reports.has(runId)) {
            reports.set(runId, {
              run_id: runId,
              org_id: orgId,
              starter_user_id: starterUserId,
              approver_user_id: null,
              report_year: Number(reportYear),
              status: "running",
              current_step: isQueued ? "queued" : "init-report-record",
              summary_json: storedPlan,
              refusal_reason: null,
              error_message: null,
              published_at: null,
            });
          }
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.orders o")) {
          const [orgId, rangeStart, rangeEnd, lastOrderId, lastLineNo, limit] = params as [
            string,
            string,
            string,
            string,
            number,
            number,
          ];
          if (orgId !== activeTenant) return { rows: [] };
          const filtered = orders
            .filter((o) => {
              const lineNo = o.line_no ?? 1;
              return (
                o.org_id === orgId &&
                o.order_month >= String(rangeStart) &&
                o.order_month <= String(rangeEnd) &&
                (o.order_id > String(lastOrderId) ||
                  (o.order_id === String(lastOrderId) && lineNo > Number(lastLineNo)))
              );
            })
            .sort((a, b) => a.order_id.localeCompare(b.order_id) || (a.line_no ?? 1) - (b.line_no ?? 1))
            .slice(0, Number(limit))
            .map((o) => ({ ...o, line_no: o.line_no ?? 1 }));
          return { rows: filtered };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET summary_json")) {
          const [orgId, runId, summaryJson] = params as [string, string, string];
          const rec = reports.get(runId);
          if (rec && rec.org_id === activeTenant && rec.org_id === orgId) {
            rec.summary_json = JSON.parse(summaryJson) as StoredReportJson;
            rec.current_step = "load-and-summarize-sales";
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET status = 'awaiting_approval'")) {
          const [orgId, runId] = params as [string, string];
          const rec = reports.get(runId);
          if (rec && rec.org_id === activeTenant && rec.org_id === orgId && rec.status === "running") {
            rec.status = "awaiting_approval";
            rec.current_step = "wait-for-admin-approval";
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET status = 'failed'")) {
          const [orgId, runId, safeMessage] = params as [string, string, string];
          const rec = reports.get(runId);
          if (
            rec &&
            rec.org_id === activeTenant &&
            rec.org_id === orgId &&
            rec.status === "running" &&
            rec.current_step === "queued"
          ) {
            rec.status = "failed";
            rec.error_message = safeMessage;
            rec.current_step = "create-workflow-instance";
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET status = 'timed_out'")) {
          const [orgId, runId] = params as [string, string];
          const rec = reports.get(runId);
          const isConfirmationTimeout = trimmed.includes("Report size confirmation timed out");
          if (rec && rec.org_id === activeTenant && rec.org_id === orgId) {
            if (isConfirmationTimeout && rec.status === "running") {
              rec.status = "timed_out";
              rec.error_message = "Report size confirmation timed out.";
              rec.current_step = "wait-for-size-confirmation";
            } else if (!isConfirmationTimeout && rec.status === "awaiting_approval") {
              rec.status = "timed_out";
              rec.error_message = "Report approval timed out after 48 hours.";
              rec.current_step = "wait-for-admin-approval";
            }
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET status = 'refused'")) {
          const [orgId, runId] = params as [string, string];
          const rec = reports.get(runId);
          if (rec && rec.org_id === activeTenant && rec.org_id === orgId) {
            if (trimmed.includes("current_step = 'verify-authority-and-publish'")) {
              // Publish refusal (demoted approver, revoked starter, or rejection).
              rec.status = "refused";
              rec.approver_user_id = (params[2] as string | null) ?? null;
              rec.refusal_reason = String(params[3]);
              rec.current_step = "verify-authority-and-publish";
            } else if (trimmed.includes("current_step = 'confirmation-declined'")) {
              if (rec.status === "running") {
                rec.status = "refused";
                rec.refusal_reason = "Report size was not confirmed by the requester.";
                rec.current_step = "confirmation-declined";
              }
            } else if (trimmed.includes("current_step = 'cancelled'")) {
              // Cancellation (by the client, or for a removed member). The reason
              // is passed as $3, so the fake stores whatever the caller recorded.
              rec.status = "refused";
              rec.refusal_reason = String(params[2]);
              rec.current_step = "cancelled";
            } else {
              rec.status = "refused";
              rec.refusal_reason = "Report starter membership revoked before data aggregation.";
              rec.current_step = "load-and-summarize-sales";
            }
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET status = 'published'")) {
          const [orgId, runId, approverUserId] = params as [string, string, string];
          const rec = reports.get(runId);
          if (
            rec &&
            rec.org_id === activeTenant &&
            rec.org_id === orgId &&
            (rec.status === "awaiting_approval" || rec.status === "published")
          ) {
            rec.status = "published";
            rec.approver_user_id = approverUserId;
            rec.current_step = "published";
            rec.published_at = rec.published_at ?? new Date().toISOString();
          }
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.reports") && trimmed.includes("ORDER BY created_at DESC")) {
          const [orgId, limit] = params as [string, number];
          const matching = [...reports.values()]
            .filter((rec) => rec.org_id === activeTenant && rec.org_id === orgId)
            .slice(0, Number(limit));
          return { rows: matching };
        }

        if (trimmed.includes("FROM public.reports")) {
          const [orgId, runId] = params as [string, string];
          const rec = reports.get(runId);
          if (!rec || rec.org_id !== activeTenant || rec.org_id !== orgId) {
            return { rows: [] };
          }
          return { rows: [rec] };
        }

        return { rows: [] };
      },
    } as unknown as PgClient;
  };

  return { reports, connectedUrls, factory };
}

export function createFakeWorkflowBinding() {
  const created: Array<{ id: string; params: SalesReportParams }> = [];
  const sentEvents: Array<{
    runId: string;
    type: string;
    payload: ReportApprovalEvent | ReportConfirmEvent;
  }> = [];
  const terminated: string[] = [];
  const workflowStateByRun = new Map<string, string>();

  const makeInstance = (id: string) => ({
    id,
    status: async () => ({ status: workflowStateByRun.get(id) ?? "running" }),
    sendEvent: async (ev: { type: string; payload: ReportApprovalEvent | ReportConfirmEvent }) => {
      sentEvents.push({ runId: id, type: ev.type, payload: ev.payload });
    },
    terminate: async () => {
      terminated.push(id);
      workflowStateByRun.set(id, "terminated");
    },
  });

  const binding = {
    create: async (opts: { id?: string; params: SalesReportParams }) => {
      const id = opts.id ?? crypto.randomUUID();
      created.push({ id, params: opts.params });
      workflowStateByRun.set(id, "running");
      return makeInstance(id);
    },
    get: async (id: string) => makeInstance(id),
  };

  const testEnv = {
    ...env,
    SALES_REPORT_WORKFLOW: binding,
  } as unknown as Cloudflare.Env;

  return { testEnv, created, sentEvents, terminated, workflowStateByRun };
}

export function createFakeWorkflowStep(options: {
  approvalPayload?: ReportApprovalEvent;
  confirmPayload?: ReportConfirmEvent;
  timeoutWait?: boolean;
  timeoutConfirmation?: boolean;
  failOnceOnStep?: string;
  onBeforePublish?: () => Promise<void>;
}) {
  const stepNames: string[] = [];
  const retryConfigs: Array<{ name: string; retries: unknown }> = [];
  let failedOnce = false;

  const step = {
    do: async (name: string, configOrCb: unknown, maybeCb?: () => Promise<unknown>) => {
      stepNames.push(name);
      const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<unknown>) : maybeCb!;
      if (typeof configOrCb !== "function") {
        retryConfigs.push({ name, retries: (configOrCb as { retries?: unknown }).retries });
      }
      if (name === "verify-authority-and-publish" && options.onBeforePublish) {
        await options.onBeforePublish();
      }
      if (options.failOnceOnStep === name && !failedOnce) {
        failedOnce = true;
        // Simulate Workflow platform retry
        try {
          await Promise.reject(new Error("Transient Neon timeout"));
        } catch {
          return cb();
        }
      }
      return cb();
    },
    waitForEvent: async (name: string, opts: { type: string; timeout?: string | number }) => {
      stepNames.push(name);
      if (opts.type === REPORT_CONFIRM_EVENT_TYPE) {
        expect(opts.timeout).toBe(REPORT_CONFIRMATION_TIMEOUT);
        if (options.timeoutWait || options.timeoutConfirmation) {
          throw new Error("WorkflowStepEvent timeout");
        }
        return { payload: options.confirmPayload! };
      }
      expect(opts.type).toBe(REPORT_APPROVAL_EVENT_TYPE);
      expect(opts.timeout).toBe(REPORT_APPROVAL_TIMEOUT);
      if (options.timeoutWait) {
        throw new Error("WorkflowStepEvent timeout");
      }
      return { payload: options.approvalPayload! };
    },
  };

  return { step, stepNames, retryConfigs };
}

export function tenantContext(overrides: Partial<TenantContext> & Pick<TenantContext, "orgId" | "userId">): TenantContext {
  return {
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    ...overrides,
  };
}
