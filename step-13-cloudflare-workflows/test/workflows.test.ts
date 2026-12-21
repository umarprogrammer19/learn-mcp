import { env, type WorkflowStep } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Client as PgClient } from "pg";
import type { TenantClientFactory } from "../src/db";
import type { TenantContext, TenantTier } from "../src/tenant";
import cloudflareConfig from "../cloudflare.config";
import {
  approveReport,
  executeSalesReportWorkflow,
  getReportStatus,
  REPORT_APPROVAL_EVENT_TYPE,
  REPORT_APPROVAL_TIMEOUT,
  ReportAuthorizationError,
  ReportNotFoundError,
  ReportStateError,
  startSalesReport,
  type ReportApprovalEvent,
  type SalesReportParams,
  type SalesReportSummary,
} from "../src/workflows/sales-report";

interface ReportRecord {
  run_id: string;
  org_id: string;
  starter_user_id: string;
  approver_user_id: string | null;
  report_year: number;
  status: string;
  current_step: string;
  summary_json: SalesReportSummary | null;
  refusal_reason: string | null;
  error_message: string | null;
  published_at: string | null;
}

interface FakeOrderRow {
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

async function seedAuthUser(opts: {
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

function createFakeWorkflowReportStore(orders: FakeOrderRow[]) {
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
          if (!reports.has(runId)) {
            reports.set(runId, {
              run_id: runId,
              org_id: orgId,
              starter_user_id: starterUserId,
              approver_user_id: null,
              report_year: Number(reportYear),
              status: "running",
              current_step: trimmed.includes("'queued'") ? "queued" : "init-report-record",
              summary_json: null,
              refusal_reason: null,
              error_message: null,
              published_at: null,
            });
          }
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.orders o")) {
          const [orgId, reportYear, lastOrderId, lastLineNo, limit] = params as [
            string,
            number,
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
                o.order_year === Number(reportYear) &&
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
            rec.summary_json = JSON.parse(summaryJson) as SalesReportSummary;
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
          if (rec && rec.org_id === activeTenant && rec.org_id === orgId && rec.status === "awaiting_approval") {
            rec.status = "timed_out";
            rec.error_message = "Report approval timed out after 48 hours.";
            rec.current_step = "wait-for-admin-approval";
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.reports") && trimmed.includes("SET status = 'refused'")) {
          const [orgId, runId] = params as [string, string];
          const rec = reports.get(runId);
          if (rec && rec.org_id === activeTenant && rec.org_id === orgId) {
            rec.status = "refused";
            if (params.length >= 4) {
              rec.approver_user_id = (params[2] as string | null) ?? null;
              rec.refusal_reason = String(params[3]);
              rec.current_step = "verify-authority-and-publish";
            } else {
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

function createFakeWorkflowBinding() {
  const created: Array<{ id: string; params: SalesReportParams }> = [];
  const sentEvents: Array<{ runId: string; type: string; payload: ReportApprovalEvent }> = [];
  const workflowStateByRun = new Map<string, string>();

  const binding = {
    create: async (opts: { id?: string; params: SalesReportParams }) => {
      const id = opts.id ?? crypto.randomUUID();
      created.push({ id, params: opts.params });
      workflowStateByRun.set(id, "running");
      return {
        id,
        status: async () => ({ status: workflowStateByRun.get(id) ?? "running" }),
        sendEvent: async (ev: { type: string; payload: ReportApprovalEvent }) => {
          sentEvents.push({ runId: id, type: ev.type, payload: ev.payload });
        },
      };
    },
    get: async (id: string) => ({
      id,
      status: async () => ({ status: workflowStateByRun.get(id) ?? "waiting" }),
      sendEvent: async (ev: { type: string; payload: ReportApprovalEvent }) => {
        sentEvents.push({ runId: id, type: ev.type, payload: ev.payload });
      },
    }),
  };

  const testEnv = {
    ...env,
    SALES_REPORT_WORKFLOW: binding,
  } as unknown as Cloudflare.Env;

  return { testEnv, created, sentEvents, workflowStateByRun };
}

function createFakeWorkflowStep(options: {
  approvalPayload?: ReportApprovalEvent;
  timeoutWait?: boolean;
  failOnceOnStep?: string;
  onBeforePublish?: () => Promise<void>;
}) {
  const stepNames: string[] = [];
  const retryConfigs: Array<{ name: string; retries: unknown }> = [];
  let failedOnce = false;

  const step = {
    do: async (
      name: string,
      configOrCb: unknown,
      maybeCb?: () => Promise<unknown>,
    ) => {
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

describe("Step 13: Cloudflare Workflows — GenerateSalesReportWorkflow & tools", () => {
  it("declares GenerateSalesReportWorkflow export and SALES_REPORT_WORKFLOW binding in cloudflare.config.ts", () => {
    const wfExport = cloudflareConfig.worker.exports?.GenerateSalesReportWorkflow as { type: string };
    const wfBinding = cloudflareConfig.worker.env?.SALES_REPORT_WORKFLOW as {
      type: string;
      name: string;
      worker: string;
      exportName: string;
    };
    expect(wfExport?.type).toBe("workflow");
    expect(wfBinding).toEqual({
      type: "workflow",
      name: "generate-sales-report",
      worker: "learn-mcp-step-13",
      exportName: "GenerateSalesReportWorkflow",
    });
  });

  it("runs full report lifecycle, paginated summary, waitForEvent approval, and idempotent replay", async () => {
    await seedAuthUser({
      orgId: "org-wf-shared",
      name: "Workflow Shared Org",
      slug: "wf-shared-org",
      tier: "shared",
      userId: "user-wf-member",
      email: "wf-member@example.test",
      role: "member",
    });
    await seedAuthUser({
      orgId: "org-wf-shared",
      name: "Workflow Shared Org",
      slug: "wf-shared-org",
      tier: "shared",
      userId: "user-wf-admin",
      email: "wf-admin@example.test",
      role: "admin",
    });

    const store = createFakeWorkflowReportStore([
      {
        org_id: "org-wf-shared",
        order_id: "ORD-2026-0001",
        order_month: "2026-01",
        order_year: 2026,
        customer_id: "cust-1",
        customer_name: "Ayesha",
        product_id: "prod-1",
        product_name: "Scanner",
        quantity: 2,
        unit_cents: 5000,
      },
      {
        org_id: "org-wf-shared",
        order_id: "ORD-2026-0002",
        order_month: "2026-02",
        order_year: 2026,
        customer_id: "cust-2",
        customer_name: "Bilal",
        product_id: "prod-2",
        product_name: "Printer",
        quantity: 1,
        unit_cents: 12000,
      },
    ]);

    const { testEnv, created, sentEvents, workflowStateByRun } = createFakeWorkflowBinding();
    const starterTenant: TenantContext = {
      orgId: "org-wf-shared",
      userId: "user-wf-member",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const adminTenant: TenantContext = {
      orgId: "org-wf-shared",
      userId: "user-wf-admin",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const started = await startSalesReport(testEnv, starterTenant, { year: 2026 }, { clientFactory: store.factory });
    expect(started.status).toBe("running");
    expect(created).toHaveLength(1);
    expect(created[0]!.params.tenant.orgId).toBe("org-wf-shared");

    const { step, stepNames, retryConfigs } = createFakeWorkflowStep({
      failOnceOnStep: "load-and-summarize-sales",
      approvalPayload: { approverUserId: "user-wf-admin", approved: true },
    });

    const result = await executeSalesReportWorkflow(
      testEnv,
      started.runId,
      created[0]!.params,
      step as unknown as WorkflowStep,
      { clientFactory: store.factory },
    );
    workflowStateByRun.set(started.runId, "complete");

    expect(result).toEqual({ status: "published", totalOrders: 2 });
    expect(stepNames).toEqual([
      "init-report-record",
      "load-and-summarize-sales",
      "mark-awaiting-approval",
      "wait-for-admin-approval",
      "verify-authority-and-publish",
    ]);
    expect(retryConfigs.every((r) => Boolean(r.retries))).toBe(true);

    const status = await getReportStatus(testEnv, starterTenant, started.runId, { clientFactory: store.factory });
    expect(status.status).toBe("published");
    expect(status.summary?.totalOrders).toBe(2);
    expect(status.summary?.totalRevenue).toBe("220.00");
    expect(status.summary?.byMonth).toHaveLength(2);

    // Duplicate approval after published must be rejected
    await expect(
      approveReport(testEnv, adminTenant, { runId: started.runId }, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportStateError);

    // Re-running init + publish step (idempotency) preserves published state
    const replay = await executeSalesReportWorkflow(
      testEnv,
      started.runId,
      created[0]!.params,
      createFakeWorkflowStep({ approvalPayload: { approverUserId: "user-wf-admin", approved: true } })
        .step as unknown as WorkflowStep,
      { clientFactory: store.factory },
    );
    expect(replay.status).toBe("published");
    expect(sentEvents).toHaveLength(0);
  });

  it("marks report timed_out when waitForEvent exceeds 48 hours", async () => {
    await seedAuthUser({
      orgId: "org-wf-timeout",
      name: "Timeout Org",
      slug: "timeout-org",
      tier: "enterprise",
      userId: "user-timeout-admin",
      email: "timeout-admin@example.test",
      role: "admin",
    });

    const store = createFakeWorkflowReportStore([]);
    const { testEnv, created } = createFakeWorkflowBinding();
    const entTenant: TenantContext = {
      orgId: "org-wf-timeout",
      userId: "user-timeout-admin",
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    };

    const started = await startSalesReport(testEnv, entTenant, { year: 2026 }, { clientFactory: store.factory });
    const { step } = createFakeWorkflowStep({ timeoutWait: true });
    const res = await executeSalesReportWorkflow(
      testEnv,
      started.runId,
      created[0]!.params,
      step as unknown as WorkflowStep,
      { clientFactory: store.factory },
    );
    expect(res.status).toBe("timed_out");

    const status = await getReportStatus(testEnv, entTenant, started.runId, { clientFactory: store.factory });
    expect(status.status).toBe("timed_out");
    expect(status.errorMessage).toMatch(/48 hours/i);

    await expect(
      approveReport(testEnv, entTenant, { runId: started.runId }, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportStateError);
  });

  it("enforces tenant isolation, blocks non-admin approve_report, and sends event only for awaiting_approval", async () => {
    await seedAuthUser({
      orgId: "org-wf-a",
      name: "Org A",
      slug: "org-wf-a",
      tier: "shared",
      userId: "user-a-member",
      email: "a-member@example.test",
      role: "member",
    });
    await seedAuthUser({
      orgId: "org-wf-a",
      name: "Org A",
      slug: "org-wf-a",
      tier: "shared",
      userId: "user-a-admin",
      email: "a-admin@example.test",
      role: "admin",
    });
    await seedAuthUser({
      orgId: "org-wf-b",
      name: "Org B",
      slug: "org-wf-b",
      tier: "enterprise",
      userId: "user-b-admin",
      email: "b-admin@example.test",
      role: "admin",
    });

    const store = createFakeWorkflowReportStore([]);
    const { testEnv, sentEvents } = createFakeWorkflowBinding();

    const memberA: TenantContext = {
      orgId: "org-wf-a",
      userId: "user-a-member",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const adminA: TenantContext = {
      orgId: "org-wf-a",
      userId: "user-a-admin",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const adminB: TenantContext = {
      orgId: "org-wf-b",
      userId: "user-b-admin",
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    };

    const started = await startSalesReport(testEnv, memberA, { year: 2026 }, { clientFactory: store.factory });
    // Put report into awaiting_approval
    store.reports.get(started.runId)!.status = "awaiting_approval";

    // Cross-tenant status & approval MUST fail
    await expect(
      getReportStatus(testEnv, adminB, started.runId, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportNotFoundError);
    await expect(
      approveReport(testEnv, adminB, { runId: started.runId }, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportNotFoundError);

    // Non-admin member cannot approve
    await expect(
      approveReport(testEnv, memberA, { runId: started.runId }, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportAuthorizationError);

    // Admin A succeeds
    const approved = await approveReport(testEnv, adminA, { runId: started.runId }, { clientFactory: store.factory });
    expect(approved.status).toBe("approval_sent");
    expect(sentEvents).toEqual([
      {
        runId: started.runId,
        type: REPORT_APPROVAL_EVENT_TYPE,
        payload: { approverUserId: "user-a-admin", approved: true },
      },
    ]);
  });

  it("refuses to publish when approver is demoted or starter membership is revoked before publish", async () => {
    await seedAuthUser({
      orgId: "org-wf-authz",
      name: "Authz Org",
      slug: "authz-org",
      tier: "shared",
      userId: "user-starter",
      email: "starter@example.test",
      role: "member",
    });
    await seedAuthUser({
      orgId: "org-wf-authz",
      name: "Authz Org",
      slug: "authz-org",
      tier: "shared",
      userId: "user-approver",
      email: "approver@example.test",
      role: "admin",
    });

    const store = createFakeWorkflowReportStore([]);
    const { testEnv, created } = createFakeWorkflowBinding();
    const starter: TenantContext = {
      orgId: "org-wf-authz",
      userId: "user-starter",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    // Case 1: Approver demoted from admin -> member right before publish
    const run1 = await startSalesReport(testEnv, starter, { year: 2026 }, { clientFactory: store.factory });
    const { step: demoteStep } = createFakeWorkflowStep({
      approvalPayload: { approverUserId: "user-approver", approved: true },
      onBeforePublish: async () => {
        await env.DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`)
          .bind("org-wf-authz", "user-approver")
          .run();
      },
    });
    const res1 = await executeSalesReportWorkflow(
      testEnv,
      run1.runId,
      created[0]!.params,
      demoteStep as unknown as WorkflowStep,
      { clientFactory: store.factory },
    );
    expect(res1.status).toBe("refused");
    expect(res1.refusalReason).toMatch(/no longer admin/i);
    expect(store.reports.get(run1.runId)?.published_at).toBeNull();

    // Restore approver to admin, then revoke starter before publish
    await env.DB.prepare(`UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?`)
      .bind("org-wf-authz", "user-approver")
      .run();

    const run2 = await startSalesReport(testEnv, starter, { year: 2026 }, { clientFactory: store.factory });
    const { step: revokeStep } = createFakeWorkflowStep({
      approvalPayload: { approverUserId: "user-approver", approved: true },
      onBeforePublish: async () => {
        await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
          .bind("org-wf-authz", "user-starter")
          .run();
      },
    });
    const res2 = await executeSalesReportWorkflow(
      testEnv,
      run2.runId,
      created[1]!.params,
      revokeStep as unknown as WorkflowStep,
      { clientFactory: store.factory },
    );
    expect(res2.status).toBe("refused");
    expect(res2.refusalReason).toMatch(/starter is no longer a member/i);
    expect(store.reports.get(run2.runId)?.published_at).toBeNull();
  });

  it("paginates across the 100-row boundary with composite (order_id, line_no) without dropping or duplicating line items", async () => {
    const orgId = "org-wf-boundary";
    await seedAuthUser({
      orgId,
      name: "Boundary Org",
      slug: "boundary-org",
      tier: "shared",
      userId: "user-admin-boundary",
      email: "boundary@example.test",
      role: "admin",
    });

    const boundaryOrders: FakeOrderRow[] = [];
    for (let i = 1; i <= 99; i++) {
      const id = `ord-${String(i).padStart(3, "0")}`;
      boundaryOrders.push({
        org_id: orgId,
        order_id: id,
        line_no: 1,
        order_month: "2026-06",
        order_year: 2026,
        customer_id: "cust-1",
        customer_name: "Boundary Customer",
        product_id: "prod-1",
        product_name: "Widget",
        quantity: 1,
        unit_cents: 1000,
      });
    }
    // Order ord-100 spans the 100-row page boundary: line 1 is row 100, lines 2..5 are rows 101..104
    for (let line = 1; line <= 5; line++) {
      boundaryOrders.push({
        org_id: orgId,
        order_id: "ord-100",
        line_no: line,
        order_month: "2026-06",
        order_year: 2026,
        customer_id: "cust-1",
        customer_name: "Boundary Customer",
        product_id: "prod-1",
        product_name: "Widget",
        quantity: 2,
        unit_cents: 500,
      });
    }
    boundaryOrders.push({
      org_id: orgId,
      order_id: "ord-101",
      line_no: 1,
      order_month: "2026-06",
      order_year: 2026,
      customer_id: "cust-1",
      customer_name: "Boundary Customer",
      product_id: "prod-1",
      product_name: "Widget",
      quantity: 1,
      unit_cents: 2000,
    });

    const store = createFakeWorkflowReportStore(boundaryOrders);
    const { testEnv, created } = createFakeWorkflowBinding();

    const admin: TenantContext = {
      orgId,
      userId: "user-admin-boundary",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const started = await startSalesReport(testEnv, admin, { year: 2026 }, { clientFactory: store.factory });
    const { step } = createFakeWorkflowStep({
      approvalPayload: { approverUserId: "user-admin-boundary", approved: true },
    });

    const result = await executeSalesReportWorkflow(
      testEnv,
      started.runId,
      created[0]!.params,
      step as unknown as WorkflowStep,
      { clientFactory: store.factory },
    );

    expect(result.status).toBe("published");
    const status = await getReportStatus(testEnv, admin, started.runId, { clientFactory: store.factory });
    expect(status.summary?.totalOrders).toBe(101);
    expect(status.summary?.totalUnits).toBe(110);
    expect(status.summary?.totalRevenue).toBe("1060.00");
    expect(status.summary?.byMonth).toEqual([
      { month: "2026-06", orders: 101, units: 110, revenue: "1060.00" },
    ]);
  });

  it("marks the report failed if SALES_REPORT_WORKFLOW.create() fails, without overwriting an advanced state", async () => {
    const orgId = "org-wf-create-fail";
    await seedAuthUser({
      orgId,
      name: "Create Fail Org",
      slug: "create-fail-org",
      tier: "shared",
      userId: "user-admin-fail",
      email: "fail@example.test",
      role: "admin",
    });
    const store = createFakeWorkflowReportStore([]);
    const admin: TenantContext = {
      orgId,
      userId: "user-admin-fail",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const failingEnv = {
      ...env,
      SALES_REPORT_WORKFLOW: {
        create: async () => {
          throw new Error("Workflow quota exceeded");
        },
      },
    } as unknown as Cloudflare.Env;

    await expect(
      startSalesReport(failingEnv, admin, { year: 2026 }, { clientFactory: store.factory }),
    ).rejects.toThrow("Workflow quota exceeded");

    const [failedRec] = [...store.reports.values()];
    expect(failedRec?.status).toBe("failed");
    expect(failedRec?.current_step).toBe("create-workflow-instance");
    expect(failedRec?.error_message).toBe("Workflow quota exceeded");

    const advancedStore = createFakeWorkflowReportStore([]);
    const lateFailEnv = {
      ...env,
      SALES_REPORT_WORKFLOW: {
        create: async (opts: { id: string }) => {
          const rec = advancedStore.reports.get(opts.id);
          if (rec) {
            rec.status = "awaiting_approval";
            rec.current_step = "wait-for-admin-approval";
          }
          throw new Error("Late create RPC timeout");
        },
      },
    } as unknown as Cloudflare.Env;

    await expect(
      startSalesReport(lateFailEnv, admin, { year: 2026 }, { clientFactory: advancedStore.factory }),
    ).rejects.toThrow("Late create RPC timeout");

    const [advancedRec] = [...advancedStore.reports.values()];
    expect(advancedRec?.status).toBe("awaiting_approval");
    expect(advancedRec?.current_step).toBe("wait-for-admin-approval");
    expect(advancedRec?.error_message).toBeNull();
  });
});
