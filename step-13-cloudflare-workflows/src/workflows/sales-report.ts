import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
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
export const REPORT_PAGE_SIZE = 100;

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
}

export interface ReportApprovalEvent {
  approverUserId: string;
  approved: boolean;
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

export async function executeSalesReportWorkflow(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  runId: string,
  params: SalesReportParams,
  step: Pick<WorkflowStep, "do" | "waitForEvent">,
  options?: { clientFactory?: TenantClientFactory },
): Promise<{ status: string; refusalReason?: string; totalOrders?: number }> {
  const orgId = params.tenant.orgId;
  const starterUserId = params.tenant.userId;
  const reportYear = params.year;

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
                 AND EXTRACT(YEAR FROM o.order_date)::int = $2
                 AND (o.order_id > $3 OR (o.order_id = $3 AND oi.line_no > $4))
               ORDER BY o.order_id ASC, oi.line_no ASC
               LIMIT $5`,
              [orgId, reportYear, lastOrderId, lastLineNo, REPORT_PAGE_SIZE],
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
            [orgId, runId, JSON.stringify(summary)],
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

      if (refusalReason) {
        await forTenant(
          env,
          routing,
          async (execute) => {
            await execute(
              `UPDATE public.reports
               SET status = 'refused',
                   approver_user_id = $3,
                   refusal_reason = $4,
                   current_step = 'verify-authority-and-publish',
                   updated_at = now()
               WHERE org_id = $1 AND run_id = $2 AND status IN ('awaiting_approval', 'refused')`,
              [orgId, runId, approverUserId || null, refusalReason],
            );
          },
          options?.clientFactory,
        );
        return { status: "refused", refusalReason };
      }

      await forTenant(
        env,
        routing,
        async (execute) => {
          await execute(
            `UPDATE public.reports
             SET status = 'published',
                 approver_user_id = $3,
                 current_step = 'published',
                 published_at = COALESCE(published_at, now()),
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2 AND status IN ('awaiting_approval', 'published')`,
            [orgId, runId, approverUserId],
          );
        },
        options?.clientFactory,
      );
      return { status: "published" };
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
  input: { year?: number },
  options?: { clientFactory?: TenantClientFactory },
) {
  const reportYear = input.year ?? new Date().getUTCFullYear();
  const runId = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  await forTenant(
    env,
    tenant,
    async (execute) => {
      await execute(
        `INSERT INTO public.reports (run_id, org_id, starter_user_id, report_year, status, current_step)
         VALUES ($1, $2, $3, $4, 'running', 'queued')
         ON CONFLICT (run_id) DO NOTHING`,
        [runId, tenant.orgId, tenant.userId, reportYear],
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
                current_step, summary_json, refusal_reason, error_message, published_at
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

  let workflowState: string | null = null;
  try {
    if (env.SALES_REPORT_WORKFLOW) {
      const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
      const st = await instance.status();
      workflowState = st.status;
    }
  } catch {
    workflowState = null;
  }

  const status = String(report.status);
  return {
    runId: String(report.run_id),
    orgId: String(report.org_id),
    reportYear: Number(report.report_year),
    status,
    currentStep: String(report.current_step),
    workflowState,
    starterUserId: String(report.starter_user_id),
    approverUserId: typeof report.approver_user_id === "string" ? report.approver_user_id : null,
    refusalReason: typeof report.refusal_reason === "string" ? report.refusal_reason : null,
    errorMessage: typeof report.error_message === "string" ? report.error_message : null,
    publishedAt: report.published_at ? String(report.published_at) : null,
    summary:
      status === "published" || status === "awaiting_approval"
        ? (report.summary_json as SalesReportSummary | null) ?? null
        : null,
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
