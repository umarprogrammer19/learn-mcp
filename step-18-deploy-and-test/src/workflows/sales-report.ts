import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type HyperdriveEnv, type TenantClientFactory } from "../db";
import {
  resolveVerifiedTenantContext,
  type TenantContext,
  type TenantDatabaseBinding,
  type TenantEnvelope,
  type TenantTier,
} from "../tenant";

export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const REPORT_APPROVAL_TIMEOUT = "48 hours";
export const REPORT_CONFIRM_EVENT_TYPE = "report-confirm";
export const REPORT_CONFIRMATION_TIMEOUT = "24 hours";
export const REPORT_PAGE_SIZE = 100;

/**
 * Reports that span more than a year of orders are large, so the task moves to
 * `input_required` and waits for the requester to confirm the size before the
 * Workflow aggregates any data.
 */
export const REPORT_CONFIRMATION_MONTH_THRESHOLD = 12;

export class ReportNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportNotFoundError";
  }
}

export class ReportStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportStateError";
  }
}

export class ReportAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportAuthorizationError";
  }
}

export interface SalesReportParams {
  tenant: TenantEnvelope;
  year: number;
  /** Inclusive first month (YYYY-MM). Defaults to January of `year`. */
  rangeStart?: string;
  /** Inclusive last month (YYYY-MM). Defaults to December of `year`. */
  rangeEnd?: string;
}

export interface ReportApprovalEvent {
  approverUserId: string;
  approved: boolean;
}

export interface ReportConfirmEvent {
  responderUserId: string;
  confirmed: boolean;
}

/**
 * What the Workflow was asked to produce. Stored inside `summary_json` so the
 * Tasks layer can show the requested size without a schema migration.
 */
export interface ReportRequestPlan {
  year: number;
  rangeStart: string;
  rangeEnd: string;
  monthsCovered: number;
  requiresConfirmation: boolean;
}

/** MCP Tasks status values this report maps onto. */
export type ReportTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/**
 * A single row of `public.reports` as the Tasks layer needs it, including the
 * stored plan and summary.
 */
export interface ReportTaskRecord {
  runId: string;
  orgId: string;
  starterUserId: string;
  approverUserId: string | null;
  reportYear: number;
  status: string;
  currentStep: string;
  plan: ReportRequestPlan | null;
  summary: SalesReportSummary | null;
  refusalReason: string | null;
  errorMessage: string | null;
  publishedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SalesReportSummary {
  year: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: string;
  byMonth: Array<{ month: string; orders: number; units: number; revenue: string }>;
  topProducts: Array<{ productId: string; productName: string; units: number; revenue: string }>;
  topCustomers: Array<{ customerId: string; customerName: string; orders: number; revenue: string }>;
}

const DEFAULT_STEP_RETRIES = {
  limit: 3,
  delay: "5 seconds" as const,
  backoff: "exponential" as const,
};

async function resolveOrgRoutingForWorkflow(
  env: Cloudflare.Env,
  orgId: string,
): Promise<Pick<TenantContext, "orgId" | "tier" | "databaseBinding"> | null> {
  const row = await env.DB.prepare(
    `SELECT t.org_id AS orgId, t.tier AS tier, t.database_binding AS databaseBinding, t.status AS status
     FROM tenants t
     WHERE t.org_id = ?
     LIMIT 1`,
  )
    .bind(orgId)
    .first<{ orgId: string; tier: string; databaseBinding: string; status: string }>();

  if (!row || row.orgId !== orgId || row.status !== "active") return null;
  if (row.tier !== "shared" && row.tier !== "enterprise") return null;
  if (row.databaseBinding !== "HYPERDRIVE" && row.databaseBinding !== "HYPERDRIVE_ENTERPRISE") return null;
  return {
    orgId: row.orgId,
    tier: row.tier as TenantTier,
    databaseBinding: row.databaseBinding as TenantDatabaseBinding,
  };
}

function formatCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

function monthIndex(value: string): number {
  const [yearPart, monthPart] = value.split("-");
  return Number(yearPart) * 12 + (Number(monthPart) - 1);
}

function monthFromIndex(index: number): string {
  const yearPart = Math.floor(index / 12);
  const monthPart = (index % 12) + 1;
  return `${String(yearPart).padStart(4, "0")}-${String(monthPart).padStart(2, "0")}`;
}

/**
 * Resolve the requested month range into a plan. With no explicit range the
 * plan covers the whole calendar year, matching the original step 13 behaviour.
 */
export function buildReportPlan(year: number, rangeStart?: string, rangeEnd?: string): ReportRequestPlan {
  const startIndex = monthIndex(rangeStart ?? `${String(year).padStart(4, "0")}-01`);
  const endIndex = monthIndex(rangeEnd ?? `${String(year).padStart(4, "0")}-12`);
  const monthsCovered = Math.max(1, endIndex - startIndex + 1);
  return {
    year,
    rangeStart: monthFromIndex(startIndex),
    rangeEnd: monthFromIndex(endIndex),
    monthsCovered,
    requiresConfirmation: monthsCovered > REPORT_CONFIRMATION_MONTH_THRESHOLD,
  };
}

/**
 * The step 13 rows stored a bare summary object; step 14 wraps plan and summary
 * together. Read either shape so an earlier report still opens.
 */
function readStoredPlanAndSummary(raw: unknown): {
  plan: ReportRequestPlan | null;
  summary: SalesReportSummary | null;
} {
  if (!raw || typeof raw !== "object") return { plan: null, summary: null };
  const record = raw as Record<string, unknown>;
  if ("summary" in record || "plan" in record) {
    return {
      plan: (record.plan as ReportRequestPlan | undefined) ?? null,
      summary: (record.summary as SalesReportSummary | undefined) ?? null,
    };
  }
  return { plan: null, summary: raw as SalesReportSummary };
}

/**
 * Month-range request for a sales report. Validated as JSON Schema for the
 * model; the from/to pairing rule is checked in the tool handler.
 */
export const GenerateSalesReportInputSchema = z
  .object({
    year: z.number().int().min(2000).max(2100).optional(),
    from: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
  })
  .strict();

/**
 * Map a stored report row onto an MCP Tasks status. `input_required` is
 * expressed here, at the Tasks layer, so the reports table keeps its original
 * status vocabulary.
 */
export function mapReportToTaskStatus(status: string, currentStep: string): ReportTaskStatus {
  if (status === "published") return "completed";
  if (status === "refused") return currentStep === "cancelled" ? "cancelled" : "failed";
  if (status === "failed" || status === "timed_out") return "failed";
  if (currentStep === "awaiting-size-confirmation") return "input_required";
  return "working";
}

export async function readWorkflowState(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  runId: string,
): Promise<string | null> {
  try {
    if (env.SALES_REPORT_WORKFLOW) {
      const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
      const state = await instance.status();
      return state.status;
    }
  } catch {
    return null;
  }
  return null;
}

export async function executeSalesReportWorkflow(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  runId: string,
  params: SalesReportParams,
  step: Pick<WorkflowStep, "do" | "waitForEvent">,
  options?: { clientFactory?: TenantClientFactory },
): Promise<{ status: string; refusalReason?: string; totalOrders?: number }> {
  const orgId = params.tenant.orgId;
  const starterUserId = params.tenant.userId;
  const plan = buildReportPlan(params.year, params.rangeStart, params.rangeEnd);
  const reportYear = plan.year;

  await step.do("init-report-record", { retries: DEFAULT_STEP_RETRIES }, async () => {
    const routing = await resolveOrgRoutingForWorkflow(env, orgId);
    if (!routing) {
      throw new Error("Active tenant routing not found for workflow run.");
    }
    await forTenant(
      env,
      routing,
      async (execute) => {
        await execute(
          `INSERT INTO public.reports (run_id, org_id, starter_user_id, report_year, status, current_step)
           VALUES ($1, $2, $3, $4, 'running', 'init-report-record')
           ON CONFLICT (run_id) DO NOTHING`,
          [runId, orgId, starterUserId, reportYear],
        );
      },
      options?.clientFactory,
    );
    return { initialized: true };
  });

  // Large reports wait for the requester to confirm the requested size before
  // aggregating anything. The task sits in `input_required` while it waits.
  if (plan.requiresConfirmation) {
    await step.do("mark-awaiting-confirmation", { retries: DEFAULT_STEP_RETRIES }, async () => {
      const routing = await resolveOrgRoutingForWorkflow(env, orgId);
      if (!routing) throw new Error("Active tenant routing not found.");
      await forTenant(
        env,
        routing,
        async (execute) => {
          await execute(
            `UPDATE public.reports
             SET current_step = 'awaiting-size-confirmation',
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2 AND status = 'running'`,
            [orgId, runId],
          );
        },
        options?.clientFactory,
      );
      return { awaitingConfirmation: true };
    });

    let confirmEvent: { payload: ReportConfirmEvent } | null = null;
    try {
      confirmEvent = await step.waitForEvent<ReportConfirmEvent>("wait-for-size-confirmation", {
        type: REPORT_CONFIRM_EVENT_TYPE,
        timeout: REPORT_CONFIRMATION_TIMEOUT,
      });
    } catch {
      await step.do("mark-confirmation-timed-out", { retries: DEFAULT_STEP_RETRIES }, async () => {
        const routing = await resolveOrgRoutingForWorkflow(env, orgId);
        if (routing) {
          await forTenant(
            env,
            routing,
            async (execute) => {
              await execute(
                `UPDATE public.reports
                 SET status = 'timed_out',
                     error_message = 'Report size confirmation timed out.',
                     current_step = 'wait-for-size-confirmation',
                     updated_at = now()
                 WHERE org_id = $1 AND run_id = $2 AND status = 'running'`,
                [orgId, runId],
              );
            },
            options?.clientFactory,
          );
        }
        return { timedOut: true };
      });
      return { status: "timed_out" };
    }

    const confirmResult = await step.do(
      "resolve-size-confirmation",
      { retries: DEFAULT_STEP_RETRIES },
      async () => {
        const routing = await resolveOrgRoutingForWorkflow(env, orgId);
        if (!routing) throw new Error("Active tenant routing not found.");

        if (confirmEvent?.payload?.confirmed === false) {
          await forTenant(
            env,
            routing,
            async (execute) => {
              await execute(
                `UPDATE public.reports
                 SET status = 'refused',
                     refusal_reason = 'Report size was not confirmed by the requester.',
                     current_step = 'confirmation-declined',
                     updated_at = now()
                 WHERE org_id = $1 AND run_id = $2 AND status = 'running'`,
                [orgId, runId],
              );
            },
            options?.clientFactory,
          );
          return { outcome: "declined" as const };
        }

        // The user may have been removed from the company while the task waited.
        const starter = await resolveVerifiedTenantContext(env, { extra: { sub: starterUserId, orgId } });
        if (!starter) {
          await forTenant(
            env,
            routing,
            async (execute) => {
              await execute(
                `UPDATE public.reports
                 SET status = 'refused',
                     refusal_reason = 'Task cancelled because the requesting member was removed.',
                     current_step = 'cancelled',
                     updated_at = now()
                 WHERE org_id = $1 AND run_id = $2 AND status = 'running'`,
                [orgId, runId],
              );
            },
            options?.clientFactory,
          );
          return { outcome: "removed" as const };
        }

        return { outcome: "confirmed" as const };
      },
    );

    if (confirmResult.outcome === "declined") {
      return { status: "refused", refusalReason: "Report size was not confirmed by the requester." };
    }
    if (confirmResult.outcome === "removed") {
      return { status: "cancelled", refusalReason: "Task cancelled because the requesting member was removed." };
    }
  }

  const loadResult = await step.do(
    "load-and-summarize-sales",
    { retries: DEFAULT_STEP_RETRIES },
    async () => {
      const starter = await resolveVerifiedTenantContext(env, {
        extra: { sub: starterUserId, orgId },
      });
      if (!starter) {
        const routing = await resolveOrgRoutingForWorkflow(env, orgId);
        if (routing) {
          await forTenant(
            env,
            routing,
            async (execute) => {
              await execute(
                `UPDATE public.reports
                 SET status = 'refused',
                     refusal_reason = 'Report starter membership revoked before data aggregation.',
                     current_step = 'load-and-summarize-sales',
                     updated_at = now()
                 WHERE org_id = $1 AND run_id = $2`,
                [orgId, runId],
              );
            },
            options?.clientFactory,
          );
        }
        return { refused: true, totalOrders: 0 };
      }

      const summary = await forTenant(
        env,
        starter,
        async (execute): Promise<SalesReportSummary> => {
          const monthMap = new Map<string, { orders: number; units: number; cents: number }>();
          const productMap = new Map<string, { name: string; units: number; cents: number }>();
          const customerMap = new Map<string, { name: string; orders: number; cents: number }>();
          let totalOrders = 0;
          let totalUnits = 0;
          let totalCents = 0;
          let lastOrderId = "";
          let lastLineNo = -1;
          const seenOrderIds = new Set<string>();

          while (true) {
            const page = await execute(
              `SELECT o.order_id,
                      oi.line_no,
                      to_char(o.order_date, 'YYYY-MM') AS order_month,
                      o.customer_id,
                      c.name AS customer_name,
                      oi.product_id,
                      p.name AS product_name,
                      oi.quantity,
                      ROUND(oi.unit_price * 100)::int AS unit_cents
               FROM public.orders o
               INNER JOIN public.customers c
                 ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               INNER JOIN public.order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               INNER JOIN public.products p
                 ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE o.org_id = $1
                 AND to_char(o.order_date, 'YYYY-MM') >= $2
                 AND to_char(o.order_date, 'YYYY-MM') <= $3
                 AND (o.order_id > $4 OR (o.order_id = $4 AND oi.line_no > $5))
               ORDER BY o.order_id ASC, oi.line_no ASC
               LIMIT $6`,
              [orgId, plan.rangeStart, plan.rangeEnd, lastOrderId, lastLineNo, REPORT_PAGE_SIZE],
            );

            if (page.length === 0) break;

            for (const row of page) {
              const orderId = String(row.order_id);
              const month = String(row.order_month);
              const customerId = String(row.customer_id);
              const customerName = String(row.customer_name ?? customerId);
              const productId = String(row.product_id);
              const productName = String(row.product_name ?? productId);
              const quantity = Number(row.quantity ?? 0);
              const lineCents = Number(row.unit_cents ?? 0) * quantity;

              totalUnits += quantity;
              totalCents += lineCents;

              const isNewOrder = !seenOrderIds.has(orderId);
              if (isNewOrder) {
                totalOrders += 1;
                seenOrderIds.add(orderId);
              }

              const m = monthMap.get(month) ?? { orders: 0, units: 0, cents: 0 };
              if (isNewOrder) m.orders += 1;
              m.units += quantity;
              m.cents += lineCents;
              monthMap.set(month, m);

              const p = productMap.get(productId) ?? { name: productName, units: 0, cents: 0 };
              p.units += quantity;
              p.cents += lineCents;
              productMap.set(productId, p);

              const cu = customerMap.get(customerId) ?? { name: customerName, orders: 0, cents: 0 };
              if (isNewOrder) cu.orders += 1;
              cu.cents += lineCents;
              customerMap.set(customerId, cu);
            }

            const lastRow = page[page.length - 1]!;
            lastOrderId = String(lastRow.order_id);
            lastLineNo = Number(lastRow.line_no);
            if (page.length < REPORT_PAGE_SIZE) break;
          }

          return {
            year: reportYear,
            totalOrders,
            totalUnits,
            totalRevenue: formatCents(totalCents),
            byMonth: [...monthMap.entries()]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([month, v]) => ({
                month,
                orders: v.orders,
                units: v.units,
                revenue: formatCents(v.cents),
              })),
            topProducts: [...productMap.entries()]
              .sort(([, a], [, b]) => b.cents - a.cents)
              .slice(0, 10)
              .map(([productId, v]) => ({
                productId,
                productName: v.name,
                units: v.units,
                revenue: formatCents(v.cents),
              })),
            topCustomers: [...customerMap.entries()]
              .sort(([, a], [, b]) => b.cents - a.cents)
              .slice(0, 10)
              .map(([customerId, v]) => ({
                customerId,
                customerName: v.name,
                orders: v.orders,
                revenue: formatCents(v.cents),
              })),
          };
        },
        options?.clientFactory,
      );

      await forTenant(
        env,
        starter,
        async (execute) => {
          await execute(
            `UPDATE public.reports
             SET summary_json = $3::jsonb,
                 current_step = 'load-and-summarize-sales',
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [orgId, runId, JSON.stringify({ plan, summary })],
          );
        },
        options?.clientFactory,
      );

      return { refused: false, totalOrders: summary.totalOrders };
    },
  );

  if (loadResult.refused) {
    return { status: "refused", refusalReason: "Report starter membership revoked before data aggregation." };
  }

  await step.do("mark-awaiting-approval", { retries: DEFAULT_STEP_RETRIES }, async () => {
    const routing = await resolveOrgRoutingForWorkflow(env, orgId);
    if (!routing) throw new Error("Active tenant routing not found.");
    await forTenant(
      env,
      routing,
      async (execute) => {
        await execute(
          `UPDATE public.reports
           SET status = 'awaiting_approval',
               current_step = 'wait-for-admin-approval',
               updated_at = now()
           WHERE org_id = $1 AND run_id = $2 AND status = 'running'`,
          [orgId, runId],
        );
      },
      options?.clientFactory,
    );
    return { awaitingApproval: true };
  });

  let approvalEvent: { payload: ReportApprovalEvent } | null = null;
  try {
    approvalEvent = await step.waitForEvent<ReportApprovalEvent>("wait-for-admin-approval", {
      type: REPORT_APPROVAL_EVENT_TYPE,
      timeout: REPORT_APPROVAL_TIMEOUT,
    });
  } catch {
    await step.do("mark-approval-timed-out", { retries: DEFAULT_STEP_RETRIES }, async () => {
      const routing = await resolveOrgRoutingForWorkflow(env, orgId);
      if (routing) {
        await forTenant(
          env,
          routing,
          async (execute) => {
            await execute(
              `UPDATE public.reports
               SET status = 'timed_out',
                   error_message = 'Report approval timed out after 48 hours.',
                   current_step = 'wait-for-admin-approval',
                   updated_at = now()
               WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`,
              [orgId, runId],
            );
          },
          options?.clientFactory,
        );
      }
      return { timedOut: true };
    });
    return { status: "timed_out" };
  }

  const publishResult = await step.do(
    "verify-authority-and-publish",
    { retries: DEFAULT_STEP_RETRIES },
    async () => {
      const payload = approvalEvent?.payload;
      const approverUserId = payload?.approverUserId ?? "";
      const routing = await resolveOrgRoutingForWorkflow(env, orgId);
      if (!routing) {
        throw new Error("Active tenant routing not found.");
      }

      const [approver, starter] = await Promise.all([
        resolveVerifiedTenantContext(env, { extra: { sub: approverUserId, orgId } }),
        resolveVerifiedTenantContext(env, { extra: { sub: starterUserId, orgId } }),
      ]);

      let refusalReason: string | null = null;
      if (!approver || approver.role !== "admin") {
        refusalReason = !approver
          ? "Publish refused: approver membership was revoked."
          : `Publish refused: approver role '${approver.role}' is no longer admin.`;
      } else if (!starter) {
        refusalReason = "Publish refused: report starter is no longer a member of the organization.";
      } else if (payload?.approved === false) {
        refusalReason = "Report rejected by company admin.";
      }

      // Lock the row and check its current state first. A cancellation or a
      // failure that happened while the task waited is terminal and must win,
      // so a late approval can never publish a report the client cancelled.
      return forTenant(
        env,
        routing,
        async (execute) => {
          const rows = await execute(
            `SELECT status, current_step, refusal_reason, error_message
             FROM public.reports
             WHERE org_id = $1 AND run_id = $2
             FOR UPDATE`,
            [orgId, runId],
          );
          const row = rows[0];
          if (!row) {
            return { status: "failed", refusalReason: "Report not found at publish time." };
          }

          const currentStatus = String(row.status);
          const currentStep = String(row.current_step);
          const alreadyTerminal =
            currentStatus === "published" ||
            currentStatus === "refused" ||
            currentStatus === "failed" ||
            currentStatus === "timed_out" ||
            currentStep === "cancelled";
          if (alreadyTerminal) {
            const storedReason =
              (typeof row.refusal_reason === "string" ? row.refusal_reason : null) ??
              (typeof row.error_message === "string" ? row.error_message : null);
            return { status: currentStatus, refusalReason: storedReason ?? undefined };
          }

          if (refusalReason) {
            await execute(
              `UPDATE public.reports
               SET status = 'refused',
                   approver_user_id = $3,
                   refusal_reason = $4,
                   current_step = 'verify-authority-and-publish',
                   updated_at = now()
               WHERE org_id = $1 AND run_id = $2`,
              [orgId, runId, approverUserId || null, refusalReason],
            );
            return { status: "refused", refusalReason };
          }

          await execute(
            `UPDATE public.reports
             SET status = 'published',
                 approver_user_id = $3,
                 current_step = 'published',
                 published_at = COALESCE(published_at, now()),
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [orgId, runId, approverUserId],
          );
          return { status: "published" };
        },
        options?.clientFactory,
      );
    },
  );

  return {
    ...publishResult,
    totalOrders: loadResult.totalOrders,
  };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Cloudflare.Env, SalesReportParams> {
  override async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep,
  ): Promise<{ status: string; refusalReason?: string; totalOrders?: number }> {
    return executeSalesReportWorkflow(this.env, event.instanceId, event.payload, step);
  }
}

export async function startSalesReport(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  input: { year?: number; from?: string; to?: string },
  options?: { clientFactory?: TenantClientFactory },
) {
  const year =
    input.year ?? (input.from ? Number(input.from.slice(0, 4)) : new Date().getUTCFullYear());
  const plan = buildReportPlan(year, input.from, input.to);
  const reportYear = plan.year;
  const runId = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  // The plan is stored up front so the Tasks layer can show the requested size
  // (and whether it needs confirmation) before any rows are aggregated.
  await forTenant(
    env,
    tenant,
    async (execute) => {
      await execute(
        `INSERT INTO public.reports
           (run_id, org_id, starter_user_id, report_year, status, current_step, summary_json)
         VALUES ($1, $2, $3, $4, 'running', 'queued', $5::jsonb)
         ON CONFLICT (run_id) DO NOTHING`,
        [runId, tenant.orgId, tenant.userId, reportYear, JSON.stringify({ plan, summary: null })],
      );
    },
    options?.clientFactory,
  );

  try {
    await env.SALES_REPORT_WORKFLOW.create({
      id: runId,
      params: {
        tenant: {
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId,
        },
        year: reportYear,
        rangeStart: plan.rangeStart,
        rangeEnd: plan.rangeEnd,
      },
    });
  } catch (err) {
    const safeMessage = err instanceof Error ? err.message.slice(0, 500) : "Workflow creation failed";
    await forTenant(
      env,
      tenant,
      async (execute) => {
        await execute(
          `UPDATE public.reports
           SET status = 'failed',
               error_message = $3,
               current_step = 'create-workflow-instance',
               updated_at = now()
           WHERE org_id = $1
             AND run_id = $2
             AND status = 'running'
             AND current_step = 'queued'`,
          [tenant.orgId, runId, safeMessage],
        );
      },
      options?.clientFactory,
    );
    throw err;
  }

  return {
    runId,
    orgId: tenant.orgId,
    reportYear,
    plan,
    status: "running" as const,
  };
}

export async function getReportStatus(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  runId: string,
  options?: { clientFactory?: TenantClientFactory },
) {
  const report = await forTenant(
    env,
    tenant,
    async (execute) => {
      const rows = await execute(
        `SELECT run_id, org_id, starter_user_id, approver_user_id, report_year, status,
                current_step, summary_json, refusal_reason, error_message, published_at,
                created_at, updated_at
         FROM public.reports
         WHERE org_id = $1 AND run_id = $2
         LIMIT 1`,
        [tenant.orgId, runId],
      );
      return rows[0] ?? null;
    },
    options?.clientFactory,
  );

  if (!report) {
    throw new ReportNotFoundError("Report not found.");
  }

  const status = String(report.status);
  const currentStep = String(report.current_step);
  const workflowState = await readWorkflowState(env, runId);
  const { plan, summary } = readStoredPlanAndSummary(report.summary_json);
  const hasResult = status === "published" || status === "awaiting_approval";

  return {
    runId: String(report.run_id),
    orgId: String(report.org_id),
    reportYear: Number(report.report_year),
    status,
    taskStatus: mapReportToTaskStatus(status, currentStep),
    currentStep,
    workflowState,
    starterUserId: String(report.starter_user_id),
    approverUserId: typeof report.approver_user_id === "string" ? report.approver_user_id : null,
    refusalReason: typeof report.refusal_reason === "string" ? report.refusal_reason : null,
    errorMessage: typeof report.error_message === "string" ? report.error_message : null,
    publishedAt: report.published_at ? String(report.published_at) : null,
    createdAt: report.created_at ? String(report.created_at) : null,
    updatedAt: report.updated_at ? String(report.updated_at) : null,
    plan,
    summary: hasResult ? summary : null,
  };
}

export async function approveReport(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  input: { runId: string; approved?: boolean },
  options?: { clientFactory?: TenantClientFactory },
) {
  if (tenant.role !== "admin") {
    throw new ReportAuthorizationError("Forbidden: admin role is required to approve sales reports.");
  }

  const approved = input.approved ?? true;

  await forTenant(
    env,
    tenant,
    async (execute) => {
      const rows = await execute(
        `SELECT run_id, status
         FROM public.reports
         WHERE org_id = $1 AND run_id = $2
         FOR UPDATE`,
        [tenant.orgId, input.runId],
      );
      const row = rows[0];
      if (!row) {
        throw new ReportNotFoundError("Report not found.");
      }
      const status = String(row.status);
      if (status === "published") {
        throw new ReportStateError("Report is already published.");
      }
      if (status === "refused" || status === "failed" || status === "timed_out") {
        throw new ReportStateError(`Report cannot be approved because its status is '${status}'.`);
      }
      if (status !== "awaiting_approval") {
        throw new ReportStateError(`Report is still in '${status}' and is not awaiting approval yet.`);
      }
    },
    options?.clientFactory,
  );

  const instance = await env.SALES_REPORT_WORKFLOW.get(input.runId);
  await instance.sendEvent({
    type: REPORT_APPROVAL_EVENT_TYPE,
    payload: {
      approverUserId: tenant.userId,
      approved,
    },
  });

  return {
    runId: input.runId,
    orgId: tenant.orgId,
    approved,
    approverUserId: tenant.userId,
    status: "approval_sent" as const,
  };
}

export const REPORT_TASK_LIST_LIMIT = 50;

function toReportTaskRecord(report: Record<string, unknown>): ReportTaskRecord {
  const { plan, summary } = readStoredPlanAndSummary(report.summary_json);
  return {
    runId: String(report.run_id),
    orgId: String(report.org_id),
    starterUserId: String(report.starter_user_id),
    approverUserId: typeof report.approver_user_id === "string" ? report.approver_user_id : null,
    reportYear: Number(report.report_year),
    status: String(report.status),
    currentStep: String(report.current_step),
    plan,
    summary,
    refusalReason: typeof report.refusal_reason === "string" ? report.refusal_reason : null,
    errorMessage: typeof report.error_message === "string" ? report.error_message : null,
    publishedAt: report.published_at ? String(report.published_at) : null,
    createdAt: report.created_at ? String(report.created_at) : null,
    updatedAt: report.updated_at ? String(report.updated_at) : null,
  };
}

const REPORT_TASK_COLUMNS = `run_id, org_id, starter_user_id, approver_user_id, report_year, status,
        current_step, summary_json, refusal_reason, error_message, published_at,
        created_at, updated_at`;

/**
 * Company-scoped read of one report task. A task ID that belongs to another
 * company returns `null`, exactly like an unknown ID, so the Tasks layer cannot
 * tell the two apart and never leaks that a foreign task exists.
 */
export async function getReportTask(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  runId: string,
  options?: { clientFactory?: TenantClientFactory },
): Promise<ReportTaskRecord | null> {
  const report = await forTenant(
    env,
    tenant,
    async (execute) => {
      const rows = await execute(
        `SELECT ${REPORT_TASK_COLUMNS}
         FROM public.reports
         WHERE org_id = $1 AND run_id = $2
         LIMIT 1`,
        [tenant.orgId, runId],
      );
      return rows[0] ?? null;
    },
    options?.clientFactory,
  );

  return report ? toReportTaskRecord(report) : null;
}

/** Recent report tasks for the signed-in company, newest first. */
export async function listReportTasks(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  options?: { clientFactory?: TenantClientFactory },
): Promise<ReportTaskRecord[]> {
  const rows = await forTenant(
    env,
    tenant,
    async (execute) =>
      execute(
        `SELECT ${REPORT_TASK_COLUMNS}
         FROM public.reports
         WHERE org_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [tenant.orgId, REPORT_TASK_LIST_LIMIT],
      ),
    options?.clientFactory,
  );

  return rows.map((report) => toReportTaskRecord(report));
}

/** Terminate the backing Workflow instance so no further steps run. */
async function terminateReportWorkflow(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  runId: string,
): Promise<void> {
  try {
    if (env.SALES_REPORT_WORKFLOW) {
      const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
      await instance.terminate();
    }
  } catch {
    // The instance may already be finished or gone; termination is best-effort.
  }
}

/**
 * Cancel a report task. Only the task's original owner or a company admin may
 * cancel it; membership of the company alone is never enough. The cancellation
 * is recorded in the database inside a locked transaction so it wins over a
 * concurrent publish, and the Workflow instance is then terminated.
 */
export async function cancelReportTask(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  runId: string,
  options?: { clientFactory?: TenantClientFactory; reason?: string },
) {
  // The reason is stored on the row and shown by `tasks/get` / `get_report_status`,
  // so a caller that cancels for its own reason (a removed member, for example)
  // can record why instead of the generic client-cancelled message.
  const reason = options?.reason ?? "Task cancelled by the client.";
  const record = await getReportTask(env, tenant, runId, options);
  if (!record) {
    throw new ReportNotFoundError("Report task not found.");
  }
  if (record.starterUserId !== tenant.userId && tenant.role !== "admin") {
    throw new ReportAuthorizationError(
      "Forbidden: only the task owner or a company admin may cancel this task.",
    );
  }
  if (record.status === "published") {
    throw new ReportStateError("Report is already published and cannot be cancelled.");
  }

  const alreadyCancelled = record.status === "refused" && record.currentStep === "cancelled";

  if (!alreadyCancelled) {
    await forTenant(
      env,
      tenant,
      async (execute) => {
        const rows = await execute(
          `SELECT status, current_step
           FROM public.reports
           WHERE org_id = $1 AND run_id = $2
           FOR UPDATE`,
          [tenant.orgId, runId],
        );
        const row = rows[0];
        if (!row) {
          throw new ReportNotFoundError("Report task not found.");
        }
        if (String(row.status) === "published") {
          throw new ReportStateError("Report is already published and cannot be cancelled.");
        }
        await execute(
          `UPDATE public.reports
           SET status = 'refused',
               current_step = 'cancelled',
               refusal_reason = $3,
               updated_at = now()
           WHERE org_id = $1 AND run_id = $2`,
          [tenant.orgId, runId, reason],
        );
      },
      options?.clientFactory,
    );
  }

  await terminateReportWorkflow(env, runId);

  return {
    runId,
    orgId: tenant.orgId,
    status: "cancelled" as const,
    cancelled: true,
    reason,
  };
}

/**
 * Answer a task's size confirmation. The answer must come from the same user
 * who started the task, and that user's membership is re-checked right before
 * acting: a user removed while the task waited has their task cancelled instead
 * of continued.
 */
export async function respondToReportConfirmation(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  runId: string,
  input: { confirmed: boolean },
  options?: { clientFactory?: TenantClientFactory },
) {
  const record = await getReportTask(env, tenant, runId, options);
  if (!record) {
    throw new ReportNotFoundError("Report task not found.");
  }
  if (record.starterUserId !== tenant.userId) {
    throw new ReportAuthorizationError(
      "Forbidden: only the user who started this task may answer its confirmation.",
    );
  }
  if (record.plan?.requiresConfirmation !== true) {
    throw new ReportStateError("This task does not require a size confirmation.");
  }
  if (record.currentStep !== "awaiting-size-confirmation") {
    throw new ReportStateError(
      `This task is not waiting for a confirmation (current step '${record.currentStep}').`,
    );
  }

  const responder = await resolveVerifiedTenantContext(env, {
    extra: { sub: tenant.userId, orgId: tenant.orgId },
  });
  if (!responder) {
    const removalReason = "Task cancelled because the requesting member was removed.";
    await cancelReportTask(env, tenant, runId, {
      clientFactory: options?.clientFactory,
      reason: removalReason,
    });
    return {
      runId,
      orgId: tenant.orgId,
      status: "cancelled" as const,
      cancelled: true,
      reason: removalReason,
    };
  }

  const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
  await instance.sendEvent({
    type: REPORT_CONFIRM_EVENT_TYPE,
    payload: {
      responderUserId: tenant.userId,
      confirmed: input.confirmed,
    },
  });

  return {
    runId,
    orgId: tenant.orgId,
    confirmed: input.confirmed,
    confirmedBy: tenant.userId,
    status: "confirmation_sent" as const,
    cancelled: false,
  };
}
