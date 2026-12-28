import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import type { HyperdriveEnv } from "../src/db";
import { createProtectedMcpHandler } from "../src/index";
import { createServer } from "../src/server";
import type { SqlQueryExecutor } from "../src/sales-queries";
import {
  buildReportPlan,
  cancelReportTask,
  getReportTask,
  respondToReportConfirmation,
  ReportAuthorizationError,
  ReportStateError,
  REPORT_CONFIRM_EVENT_TYPE,
  startSalesReport,
  approveReport,
} from "../src/workflows/sales-report";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CreateTaskResultSchema,
  TASKS_EXTENSION_ID,
  TASK_POLL_INTERVAL_MS,
  buildReportFallbackResult,
  buildReportTaskResult,
  clientSupportsTasks,
  createTasksExtension,
  initialTaskDescriptor,
} from "../src/tasks";
import {
  createFakeWorkflowBinding,
  createFakeWorkflowReportStore,
  seedAuthUser,
  tenantContext,
  type ReportRecord,
} from "./helpers/report-harness";
import { signTestAccessToken } from "./auth-helpers";

/**
 * Step 14 tests: the Tasks layer.
 *
 * Two levels are covered. The report-layer tests drive `cancelReportTask`,
 * `respondToReportConfirmation` and `getReportTask` directly against the
 * in-memory report store, and they carry the authorization rules: cross-company
 * isolation, owner-or-admin cancellation, cancellation beating a later publish,
 * and a removed member cancelling a waiting task. The wire tests drive the same
 * behaviour through the real `/mcp` server, the real OAuth token path and the
 * `tasks/get`, `tasks/update` and `tasks/cancel` methods.
 */

const ORG_A = "org-task-a";
const ORG_B = "org-task-b";
const USER_A_OWNER = "user-task-a-owner";
const USER_A_OTHER = "user-task-a-other";
const USER_A_ADMIN = "user-task-a-admin";
const USER_B_ADMIN = "user-task-b-admin";

async function seedTaskOrgs() {
  await seedAuthUser({
    orgId: ORG_A,
    name: "Task Org A",
    slug: "org-task-a",
    tier: "shared",
    userId: USER_A_OWNER,
    email: "task-a-owner@example.test",
    role: "member",
  });
  await seedAuthUser({
    orgId: ORG_A,
    name: "Task Org A",
    slug: "org-task-a",
    tier: "shared",
    userId: USER_A_OTHER,
    email: "task-a-other@example.test",
    role: "member",
  });
  await seedAuthUser({
    orgId: ORG_A,
    name: "Task Org A",
    slug: "org-task-a",
    tier: "shared",
    userId: USER_A_ADMIN,
    email: "task-a-admin@example.test",
    role: "admin",
  });
  await seedAuthUser({
    orgId: ORG_B,
    name: "Task Org B",
    slug: "org-task-b",
    tier: "enterprise",
    userId: USER_B_ADMIN,
    email: "task-b-admin@example.test",
    role: "admin",
  });
}

const ORG_A_MEMBER = () => tenantContext({ orgId: ORG_A, userId: USER_A_OWNER });
const ORG_A_OTHER = () => tenantContext({ orgId: ORG_A, userId: USER_A_OTHER });
const ORG_A_ADMIN = () => tenantContext({ orgId: ORG_A, userId: USER_A_ADMIN, role: "admin" });
const ORG_B_ADMIN = () =>
  tenantContext({
    orgId: ORG_B,
    userId: USER_B_ADMIN,
    role: "admin",
    tier: "enterprise",
    databaseBinding: "HYPERDRIVE_ENTERPRISE",
  });

/** A report row that needs a confirmation, as the Workflow stores it while waiting. */
function confirmationPlanRecord(runId: string, starterUserId: string): ReportRecord {
  return {
    run_id: runId,
    org_id: ORG_A,
    starter_user_id: starterUserId,
    approver_user_id: null,
    report_year: 2026,
    status: "running",
    current_step: "awaiting-size-confirmation",
    summary_json: {
      plan: {
        year: 2026,
        rangeStart: "2025-01",
        rangeEnd: "2026-01",
        monthsCovered: 13,
        requiresConfirmation: true,
      },
      summary: null,
    },
    refusal_reason: null,
    error_message: null,
    published_at: null,
  };
}

describe("Step 14: report task authorization at the report layer", () => {
  it("makes a foreign or unknown task id indistinguishable", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv } = createFakeWorkflowBinding();

    const started = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });

    // Another company cannot read the task, and sees the same value as an unknown id.
    expect(await getReportTask(testEnv, ORG_B_ADMIN(), started.runId, { clientFactory: store.factory })).toBeNull();
    expect(await getReportTask(testEnv, ORG_A_MEMBER(), "does-not-exist", { clientFactory: store.factory })).toBeNull();

    // Cancelling from another company and cancelling an unknown id raise the identical error.
    await expect(
      cancelReportTask(testEnv, ORG_B_ADMIN(), started.runId, { clientFactory: store.factory }),
    ).rejects.toThrow("Report task not found.");
    await expect(
      cancelReportTask(testEnv, ORG_A_MEMBER(), "does-not-exist", { clientFactory: store.factory }),
    ).rejects.toThrow("Report task not found.");

    // The owner still reads the task normally.
    const own = await getReportTask(testEnv, ORG_A_MEMBER(), started.runId, { clientFactory: store.factory });
    expect(own?.orgId).toBe(ORG_A);
    expect(own?.starterUserId).toBe(USER_A_OWNER);
  });

  it("lets only the task owner or a company admin cancel", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv, terminated } = createFakeWorkflowBinding();

    const started = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });

    // A different member of the same company is not the owner and not an admin.
    await expect(
      cancelReportTask(testEnv, ORG_A_OTHER(), started.runId, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportAuthorizationError);
    expect(store.reports.get(started.runId)?.status).toBe("running");
    expect(terminated).toHaveLength(0);

    // A company admin may cancel a task they did not start.
    const cancelled = await cancelReportTask(testEnv, ORG_A_ADMIN(), started.runId, {
      clientFactory: store.factory,
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelled).toBe(true);
    expect(store.reports.get(started.runId)?.status).toBe("refused");
    expect(store.reports.get(started.runId)?.current_step).toBe("cancelled");
    expect(terminated).toContain(started.runId);

    // Cancelling again is idempotent and still reports cancelled.
    const again = await cancelReportTask(testEnv, ORG_A_MEMBER(), started.runId, {
      clientFactory: store.factory,
    });
    expect(again.status).toBe("cancelled");
  });

  it("cancellation prevents a later publish and cannot undo a published report", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv } = createFakeWorkflowBinding();

    const started = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });
    // Put the report where an admin would approve it.
    store.reports.get(started.runId)!.status = "awaiting_approval";
    store.reports.get(started.runId)!.current_step = "wait-for-admin-approval";

    await cancelReportTask(testEnv, ORG_A_MEMBER(), started.runId, { clientFactory: store.factory });

    // A late approval must be refused: the row is refused/cancelled, not awaiting_approval.
    await expect(
      approveReport(testEnv, ORG_A_ADMIN(), { runId: started.runId }, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportStateError);

    // A published report cannot be cancelled either.
    const published = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });
    store.reports.get(published.runId)!.status = "published";
    store.reports.get(published.runId)!.current_step = "published";
    await expect(
      cancelReportTask(testEnv, ORG_A_MEMBER(), published.runId, { clientFactory: store.factory }),
    ).rejects.toThrow(ReportStateError);
  });

  it("cancels a waiting task when the requesting member was removed mid-wait", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv, sentEvents, terminated } = createFakeWorkflowBinding();

    const started = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });
    store.reports.set(started.runId, confirmationPlanRecord(started.runId, USER_A_OWNER));

    // The member is removed while the task waits for its size confirmation.
    await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
      .bind(ORG_A, USER_A_OWNER)
      .run();

    const result = await respondToReportConfirmation(
      testEnv,
      ORG_A_MEMBER(),
      started.runId,
      { confirmed: true },
      { clientFactory: store.factory },
    );

    expect(result.status).toBe("cancelled");
    expect(result.cancelled).toBe(true);
    // No confirmation event is sent, and the Workflow is terminated instead.
    expect(sentEvents).toHaveLength(0);
    expect(terminated).toContain(started.runId);
    expect(store.reports.get(started.runId)?.status).toBe("refused");
    expect(store.reports.get(started.runId)?.refusal_reason).toMatch(/member was removed/i);
  });

  it("sends a confirmation event for the starter and refuses anyone else", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv, sentEvents } = createFakeWorkflowBinding();

    const started = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });
    const record = confirmationPlanRecord(started.runId, USER_A_OWNER);
    store.reports.set(started.runId, record);

    // A co-worker cannot answer a confirmation they did not start.
    await expect(
      respondToReportConfirmation(testEnv, ORG_A_OTHER(), started.runId, { confirmed: true }, {
        clientFactory: store.factory,
      }),
    ).rejects.toThrow(ReportAuthorizationError);

    // The starter's answer is forwarded to the Workflow.
    const result = await respondToReportConfirmation(
      testEnv,
      ORG_A_MEMBER(),
      started.runId,
      { confirmed: true },
      { clientFactory: store.factory },
    );
    expect(result.status).toBe("confirmation_sent");
    expect(result.cancelled).toBe(false);
    expect(sentEvents).toEqual([
      {
        runId: started.runId,
        type: REPORT_CONFIRM_EVENT_TYPE,
        payload: { responderUserId: USER_A_OWNER, confirmed: true },
      },
    ]);

    // A task that never needed confirmation rejects the answer.
    const plain = await startSalesReport(testEnv, ORG_A_MEMBER(), { year: 2026 }, {
      clientFactory: store.factory,
    });
    await expect(
      respondToReportConfirmation(testEnv, ORG_A_MEMBER(), plain.runId, { confirmed: true }, {
        clientFactory: store.factory,
      }),
    ).rejects.toThrow(ReportStateError);
  });
});

/**
 * Strict 2026-07-28 (SEP-2663) wire shape of a `tasks/*` result. Rejects legacy
 * `ttl` and `pollInterval` fields so regressions fail loudly.
 */
const TaskWireResult = z
  .looseObject({
    taskId: z.string().min(1),
    status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    statusMessage: z.string().optional(),
    ttlMs: z.union([z.number().int().min(0), z.null()]),
    pollIntervalMs: z.number().int().min(0).optional(),
    result: z.record(z.string(), z.unknown()).optional(),
    error: z.object({ code: z.number(), message: z.string() }).optional(),
    inputRequests: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((val) => !("ttl" in val) && !("pollInterval" in val), {
    message: "Task descriptor must use ttlMs/pollIntervalMs, not legacy ttl/pollInterval.",
  });
type WireTask = z.infer<typeof TaskWireResult>;

/**
 * Strict 2026-07-28 (SEP-2663) flat `CreateTaskResult` schema. Rejects nested
 * `task` objects, `structuredContent`, and legacy `ttl`/`pollInterval`.
 */
const CreateTaskWireResult = CreateTaskResultSchema.refine(
  (val) => !("task" in val) && !("structuredContent" in val),
  {
    message: "CreateTaskResult must be flat without `task` or `structuredContent`.",
  },
).refine((val) => !("ttl" in val) && !("pollInterval" in val), {
  message: "CreateTaskResult must use ttlMs/pollIntervalMs, not legacy ttl/pollInterval.",
});

function buildProtectedTasksHandler(store: ReturnType<typeof createFakeWorkflowReportStore>) {
  const executor: SqlQueryExecutor = async () => [];
  const handler = createMcpHandler(
    () => createServer(() => undefined, { queryExecutor: executor, clientFactory: store.factory }),
    { route: "/mcp", legacy: "reject" },
  );
  return createProtectedMcpHandler(
    createAuth(env),
    getAuthBaseURL(env),
    getMcpResource(env),
    (req, authInfo) => handler.fetch(req, { authInfo }),
  );
}

async function callToolWire(
  protectedHandler: (request: Request) => Promise<Response>,
  token: string,
  name: string,
  args: Record<string, unknown>,
  clientCapabilities: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const req = new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `wire-${crypto.randomUUID()}`,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "tasks-wire-client", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: clientCapabilities,
        },
      },
    }),
  });
  const res = await protectedHandler(req);
  expect(res.status).toBe(200);
  const contentType = res.headers.get("content-type") ?? "";
  let message: { result?: Record<string, unknown>; error?: { code: number; message: string } };
  if (contentType.includes("text/event-stream")) {
    const text = await res.text();
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    expect(dataLines.length).toBeGreaterThan(0);
    message = JSON.parse(dataLines[dataLines.length - 1]);
  } else {
    message = (await res.json()) as typeof message;
  }
  expect(message.error).toBeUndefined();
  return message.result ?? {};
}

async function connectTasks(
  sub: string,
  orgId: string,
  store: ReturnType<typeof createFakeWorkflowReportStore>,
  options?: { advertiseTasks?: boolean },
) {
  const advertiseTasks = options?.advertiseTasks ?? true;
  const token = await signTestAccessToken({ sub, orgId });
  const client = new Client(
    { name: "tasks-wire-client", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      capabilities: advertiseTasks
        ? { extensions: { [TASKS_EXTENSION_ID]: {} } }
        : {},
    },
  );
  const protectedHandler = buildProtectedTasksHandler(store);
  const transport = new StreamableHTTPClientTransport(new URL("https://example.com/mcp"), {
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set("Authorization", `Bearer ${token}`);
      return protectedHandler(request);
    },
  });
  await client.connect(transport);

  // `tasks/get`, `tasks/cancel` and `tasks/update` are extension methods the
  // typed `request()` surface does not list, so call them through the explicit
  // result-schema overload with no codec patching.
  const raw = client as unknown as {
    request(
      request: { method: string; params: Record<string, unknown> },
      resultSchema: unknown,
    ): Promise<WireTask>;
  };
  return {
    token,
    protectedHandler,
    client,
    capabilities: () => client.getServerCapabilities(),
    get: (taskId: string) => raw.request({ method: "tasks/get", params: { taskId } }, TaskWireResult),
    cancel: (taskId: string) => raw.request({ method: "tasks/cancel", params: { taskId } }, TaskWireResult),
    update: (taskId: string, inputResponses?: Record<string, unknown>) =>
      raw.request(
        { method: "tasks/update", params: inputResponses ? { taskId, inputResponses } : { taskId } },
        TaskWireResult,
      ),
  };
}

/**
 * A Tasks-only server behind the same stateless MCP handler the deployed Worker
 * uses, with the report store faked and the fake Workflow injected through
 * `env`. Unlike `connectTasks` (which runs the full OAuth path and the real
 * `env`), this lets a test observe the confirmation event the Workflow
 * receives. The real SDK request dispatch still runs, including the protocol's
 * lift of the `inputResponses` retry field out of `params`.
 */
async function connectTasksWithEnv(
  testEnv: Cloudflare.Env,
  tenant: ReturnType<typeof tenantContext>,
  store: ReturnType<typeof createFakeWorkflowReportStore>,
) {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "tasks-env", version: "1.0.0" }, { capabilities: {} });
      createTasksExtension({
        env: testEnv as Cloudflare.Env & Partial<HyperdriveEnv>,
        requireTenantContext: async () => tenant,
        clientFactory: store.factory,
      }).attach(server);
      return server;
    },
    { route: "/mcp", legacy: "reject" },
  );
  const client = new Client(
    { name: "tasks-env-client", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      capabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL("https://example.com/mcp"), {
    fetch: (input, init) => handler.fetch(new Request(input, init)),
  });
  await client.connect(transport);

  const raw = client as unknown as {
    request(
      request: { method: string; params: Record<string, unknown> },
      resultSchema: unknown,
    ): Promise<WireTask>;
  };
  return {
    get: (taskId: string) => raw.request({ method: "tasks/get", params: { taskId } }, TaskWireResult),
    update: (taskId: string, inputResponses?: Record<string, unknown>) =>
      raw.request(
        { method: "tasks/update", params: inputResponses ? { taskId, inputResponses } : { taskId } },
        TaskWireResult,
      ),
    close: async () => {
      await client.close();
    },
  };
}

function wireReport(overrides: Partial<ReportRecord> & Pick<ReportRecord, "run_id">): ReportRecord {
  return {
    org_id: ORG_A,
    starter_user_id: USER_A_OWNER,
    approver_user_id: null,
    report_year: 2026,
    status: "running",
    current_step: "queued",
    summary_json: null,
    refusal_reason: null,
    error_message: null,
    published_at: null,
    ...overrides,
  };
}

describe("Step 14: Tasks extension over the MCP wire", () => {
  it("advertises the Tasks extension", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const conn = await connectTasks(USER_A_OWNER, ORG_A, store);
    try {
      const capabilities = conn.capabilities() as
        | { extensions?: Record<string, unknown> }
        | undefined;
      expect(capabilities?.extensions?.[TASKS_EXTENSION_ID]).toBeDefined();
    } finally {
      await conn.client.close();
    }
  });

  it("projects the report row into every task status a client polls", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    store.reports.set(
      "task-working",
      wireReport({ run_id: "task-working", current_step: "load-and-summarize-sales" }),
    );
    store.reports.set(
      "task-input",
      wireReport({
        run_id: "task-input",
        current_step: "awaiting-size-confirmation",
        summary_json: {
          plan: {
            year: 2026,
            rangeStart: "2025-01",
            rangeEnd: "2026-01",
            monthsCovered: 13,
            requiresConfirmation: true,
          },
          summary: null,
        },
      }),
    );
    store.reports.set(
      "task-done",
      wireReport({
        run_id: "task-done",
        status: "published",
        current_step: "published",
        published_at: "2026-12-01T00:00:00.000Z",
        summary_json: {
          plan: buildReportPlan(2026),
          summary: {
            year: 2026,
            totalOrders: 3,
            totalUnits: 5,
            totalRevenue: "30.00",
            byMonth: [],
            topProducts: [],
            topCustomers: [],
          },
        },
      }),
    );
    store.reports.set(
      "task-failed",
      wireReport({
        run_id: "task-failed",
        status: "failed",
        current_step: "create-workflow-instance",
        error_message: "Workflow create failed",
      }),
    );
    store.reports.set(
      "task-cancelled",
      wireReport({
        run_id: "task-cancelled",
        status: "refused",
        current_step: "cancelled",
        refusal_reason: "Task cancelled by the client.",
      }),
    );

    const conn = await connectTasks(USER_A_OWNER, ORG_A, store);
    try {
      const working = await conn.get("task-working");
      expect(working.status).toBe("working");
      expect(working.taskId).toBe("task-working");
      expect(working.ttlMs).toBeNull();
      expect(working.pollIntervalMs).toBe(TASK_POLL_INTERVAL_MS);
      expect("ttl" in working).toBe(false);
      expect("pollInterval" in working).toBe(false);

      const input = await conn.get("task-input");
      expect(input.status).toBe("input_required");
      expect(input.inputRequests?.confirm).toBeDefined();

      const done = await conn.get("task-done");
      expect(done.status).toBe("completed");
      expect(done.result?.summary).toMatchObject({ totalOrders: 3 });

      const failed = await conn.get("task-failed");
      expect(failed.status).toBe("failed");
      expect(failed.error?.message).toBe("Workflow create failed");

      const cancelled = await conn.get("task-cancelled");
      expect(cancelled.status).toBe("cancelled");
    } finally {
      await conn.client.close();
    }
  });

  it("hides a foreign task behind the same not-found error as an unknown id", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    store.reports.set("task-foreign", wireReport({ run_id: "task-foreign" }));

    const conn = await connectTasks(USER_B_ADMIN, ORG_B, store);
    try {
      await expect(conn.get("task-foreign")).rejects.toThrow("Task not found.");
      await expect(conn.cancel("task-foreign")).rejects.toThrow("Task not found.");
      await expect(conn.get("no-such-task")).rejects.toThrow("Task not found.");
    } finally {
      await conn.client.close();
    }
  });

  it("requires an answer on tasks/update and enforces cancel authorization", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    store.reports.set("task-owner", wireReport({ run_id: "task-owner" }));

    const owner = await connectTasks(USER_A_OWNER, ORG_A, store);
    const other = await connectTasks(USER_A_OTHER, ORG_A, store);
    try {
      // A bare tasks/update carries no confirmation answer.
      await expect(owner.update("task-owner")).rejects.toThrow(/confirmation answer/);

      // A same-company member who is not the owner cannot cancel.
      await expect(other.cancel("task-owner")).rejects.toThrow(/only the task owner or a company admin/);
      expect(store.reports.get("task-owner")?.status).toBe("running");

      // The owner can cancel, and the task reads cancelled afterwards.
      const cancelled = await owner.cancel("task-owner");
      expect(cancelled.status).toBe("cancelled");
      expect(store.reports.get("task-owner")?.status).toBe("refused");
    } finally {
      await owner.client.close();
      await other.client.close();
    }
  });

  it("refuses a member removed while their task waits", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    store.reports.set("task-waiting", confirmationPlanRecord("task-waiting", USER_A_OWNER));

    const conn = await connectTasks(USER_A_OWNER, ORG_A, store);
    try {
      // The member is removed while the task waits for its size confirmation.
      await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
        .bind(ORG_A, USER_A_OWNER)
        .run();

      // Membership is resolved from the database on every request, so once the
      // member is gone the token no longer maps to a company and the removed
      // user can neither read, answer nor cancel the task. Each call is refused
      // with the same not-found error as a foreign or unknown task, so the
      // removed user learns nothing about the task's state.
      await expect(conn.get("task-waiting")).rejects.toThrow("Task not found.");
      await expect(
        conn.update("task-waiting", { confirm: { action: "accept", content: { confirm: true } } }),
      ).rejects.toThrow("Task not found.");
      await expect(conn.cancel("task-waiting")).rejects.toThrow("Task not found.");

      // None of those refused calls touched the waiting task.
      expect(store.reports.get("task-waiting")?.status).toBe("running");
      expect(store.reports.get("task-waiting")?.current_step).toBe("awaiting-size-confirmation");
    } finally {
      await conn.client.close();
    }
  });
});

/**
 * Regression coverage for the `tasks/update` elicitation path. The protocol
 * treats `inputResponses` as a retry field: it rides inside `params` on the
 * wire, but the SDK lifts it out of `params` before the handler runs and exposes
 * it on `ctx.mcpReq.inputResponses`. These tests drive that real lift over the
 * in-memory transport, so reading `params.inputResponses` again (which is always
 * empty once the SDK has lifted it) fails them.
 */
describe("Step 14: Tasks elicitation via the lifted inputResponses", () => {
  it("lets the owner accept and forwards the confirmation to the Workflow", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv, sentEvents } = createFakeWorkflowBinding();
    const runId = "task-confirm-accept";
    store.reports.set(runId, confirmationPlanRecord(runId, USER_A_OWNER));

    const conn = await connectTasksWithEnv(testEnv, ORG_A_MEMBER(), store);
    try {
      // While it waits, the task is `input_required` and carries the form.
      const waiting = await conn.get(runId);
      expect(waiting.status).toBe("input_required");
      expect(waiting.inputRequests?.confirm).toBeDefined();

      // The owner accepts. The answer travels as the `inputResponses` retry
      // field, which the SDK lifts out of `params` before the handler sees it.
      const answered = await conn.update(runId, {
        confirm: { action: "accept", content: { confirm: true } },
      });
      expect(answered.taskId).toBe(runId);

      // The confirmation reached the Workflow as a `report-confirm` event.
      expect(sentEvents).toEqual([
        {
          runId,
          type: REPORT_CONFIRM_EVENT_TYPE,
          payload: { responderUserId: USER_A_OWNER, confirmed: true },
        },
      ]);

      // Once the Workflow resumes past the confirmation step, the task leaves
      // `input_required` and reads as working again.
      store.reports.get(runId)!.current_step = "resolve-size-confirmation";
      const resumed = await conn.get(runId);
      expect(resumed.status).not.toBe("input_required");
      expect(resumed.status).toBe("working");
    } finally {
      await conn.close();
    }
  });

  it("treats an explicit decline as an answer instead of a missing one", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv, sentEvents } = createFakeWorkflowBinding();
    const runId = "task-confirm-decline";
    store.reports.set(runId, confirmationPlanRecord(runId, USER_A_OWNER));

    const conn = await connectTasksWithEnv(testEnv, ORG_A_MEMBER(), store);
    try {
      // A decline is a valid answer, so the call must not raise the "must carry
      // the task's confirmation answer" error, and the Workflow is told the user
      // did not confirm.
      const declined = await conn.update(runId, { confirm: { action: "decline" } });
      expect(declined.taskId).toBe(runId);
      expect(sentEvents).toEqual([
        {
          runId,
          type: REPORT_CONFIRM_EVENT_TYPE,
          payload: { responderUserId: USER_A_OWNER, confirmed: false },
        },
      ]);
    } finally {
      await conn.close();
    }
  });

  it("answers a foreign task's validly-answered update with the not-found error", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const { testEnv } = createFakeWorkflowBinding();
    const runId = "task-confirm-foreign";
    store.reports.set(runId, confirmationPlanRecord(runId, USER_A_OWNER));

    // A different company answers with a perfectly valid confirmation. The call
    // must fail for authorization, with the same not-found error as an unknown
    // id — never the "missing answer" error, which would prove the answer was
    // dropped rather than the task hidden.
    const conn = await connectTasksWithEnv(testEnv, ORG_B_ADMIN(), store);
    try {
      await expect(
        conn.update(runId, { confirm: { action: "accept", content: { confirm: true } } }),
      ).rejects.toThrow("Task not found.");
    } finally {
      await conn.close();
    }
  });
});

describe("Step 14: Tasks extension registration guards and handle shape", () => {
  const deps = {
    env: env as Cloudflare.Env,
    requireTenantContext: async () => null,
  };

  it("attaches idempotently and refuses a second Tasks extension on the same server", () => {
    const server = new McpServer({ name: "guard-server", version: "0.0.1" }, { capabilities: {} });
    const extension = createTasksExtension(deps);
    expect(() => extension.attach(server)).not.toThrow();
    expect(() => extension.attach(server)).not.toThrow();

    const second = createTasksExtension(deps);
    expect(() => second.attach(server)).toThrow(/only one Tasks extension/);
  });

  it("refuses to attach once the server is connected", async () => {
    const server = new McpServer({ name: "guard-server-2", version: "0.0.1" }, { capabilities: {} });
    const [serverTransport] = (
      await import("@modelcontextprotocol/server")
    ).InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    try {
      const extension = createTasksExtension(deps);
      expect(() => extension.attach(server)).toThrow(/before connecting/);
    } finally {
      await server.close();
    }
  });

  it("returns a flat 2026-07-28 CreateTaskResult only when Tasks is negotiated", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const conn = await connectTasks(USER_A_OWNER, ORG_A, store, { advertiseTasks: true });
    const createSpy = vi
      .spyOn(env.SALES_REPORT_WORKFLOW, "create")
      .mockImplementation(async (options) => ({ id: options?.id ?? "wf-test" }) as unknown as WorkflowInstance);
    try {
      const raw = await callToolWire(
        conn.protectedHandler,
        conn.token,
        "generate_sales_report",
        { from: "2025-01", to: "2026-06" },
        { extensions: { [TASKS_EXTENSION_ID]: {} } },
      );

      const parsed = CreateTaskWireResult.parse(raw);
      expect(parsed.resultType).toBe("task");
      expect(parsed.status).toBe("working");
      expect(parsed.ttlMs).toBeNull();
      expect(parsed.pollIntervalMs).toBe(TASK_POLL_INTERVAL_MS);
      expect(parsed.statusMessage).toMatch(/confirm/i);
      expect("task" in raw).toBe(false);
      expect("structuredContent" in raw).toBe(false);
      expect("ttl" in raw).toBe(false);
      expect("pollInterval" in raw).toBe(false);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(store.reports.has(parsed.taskId)).toBe(true);

      // The returned top-level taskId must be directly pollable with tasks/get.
      const polled = await conn.get(parsed.taskId);
      expect(polled.taskId).toBe(parsed.taskId);
      expect(polled.status).toBe("working");
    } finally {
      createSpy.mockRestore();
      await conn.client.close();
    }
  });

  it("never returns resultType='task' when the client did not negotiate Tasks", async () => {
    await seedTaskOrgs();
    const store = createFakeWorkflowReportStore([]);
    const conn = await connectTasks(USER_A_OWNER, ORG_A, store, { advertiseTasks: false });
    const createSpy = vi
      .spyOn(env.SALES_REPORT_WORKFLOW, "create")
      .mockImplementation(async (options) => ({ id: options?.id ?? "wf-test" }) as unknown as WorkflowInstance);
    try {
      // Unpatched SDK client.callTool must succeed because the server returns
      // resultType: "complete", never "task".
      const sdkResult = await conn.client.callTool({
        name: "generate_sales_report",
        arguments: { year: 2026 },
      });
      expect(sdkResult.isError).not.toBe(true);
      const text = (sdkResult.content ?? [])
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
      expect(text).toMatch(/get_report_status/);
      const structured = sdkResult.structuredContent as {
        runId: string;
        orgId: string;
        reportYear: number;
        status: string;
      };
      expect(structured.orgId).toBe(ORG_A);
      expect(structured.reportYear).toBe(2026);
      expect(structured.status).toBe("queued");
      expect(store.reports.has(structured.runId)).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);

      // Also check the raw wire response explicitly for resultType === "complete".
      const raw = await callToolWire(
        conn.protectedHandler,
        conn.token,
        "generate_sales_report",
        { year: 2026 },
        {},
      );
      expect(raw.resultType).toBe("complete");
      expect(raw.resultType).not.toBe("task");
      expect("task" in raw).toBe(false);
      expect("taskId" in raw).toBe(false);
      expect(createSpy).toHaveBeenCalledTimes(2);
    } finally {
      createSpy.mockRestore();
      await conn.client.close();
    }
  });

  it("treats missing or malformed Tasks capability declarations as not negotiated", () => {
    const makeCtx = (envelope: unknown) =>
      ({ mcpReq: { envelope } }) as unknown as Parameters<typeof clientSupportsTasks>[0];

    expect(clientSupportsTasks(undefined)).toBe(false);
    expect(clientSupportsTasks(makeCtx(undefined))).toBe(false);
    expect(clientSupportsTasks(makeCtx(null))).toBe(false);
    expect(clientSupportsTasks(makeCtx({}))).toBe(false);
    expect(clientSupportsTasks(makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: null }))).toBe(false);
    expect(clientSupportsTasks(makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: { extensions: [] } }))).toBe(false);
    expect(
      clientSupportsTasks(
        makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION_ID]: false } } }),
      ),
    ).toBe(false);
    expect(
      clientSupportsTasks(
        makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION_ID]: null } } }),
      ),
    ).toBe(false);
    expect(
      clientSupportsTasks(
        makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION_ID]: "yes" } } }),
      ),
    ).toBe(false);
    expect(
      clientSupportsTasks(
        makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION_ID]: [] } } }),
      ),
    ).toBe(false);
    expect(
      clientSupportsTasks(
        makeCtx({ [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } } }),
      ),
    ).toBe(true);
  });

  it("builds a flat 2026-07-28 task handle and a complete fallback payload", () => {
    const started = {
      runId: "run-123",
      orgId: ORG_A,
      reportYear: 2026,
      plan: buildReportPlan(2026, "2025-01", "2026-01"),
    };
    const handle = buildReportTaskResult(started);
    expect(handle.resultType).toBe("task");
    expect(handle.taskId).toBe("run-123");
    expect(handle.status).toBe("working");
    expect(handle.ttlMs).toBeNull();
    expect(handle.pollIntervalMs).toBe(TASK_POLL_INTERVAL_MS);
    expect("task" in handle).toBe(false);
    expect("structuredContent" in handle).toBe(false);
    expect("ttl" in handle).toBe(false);
    expect("pollInterval" in handle).toBe(false);
    expect(CreateTaskWireResult.parse(handle).taskId).toBe("run-123");

    const fallback = buildReportFallbackResult(started);
    expect("resultType" in fallback).toBe(false);
    expect(fallback.content[0]?.text).toMatch(/get_report_status/);
    expect(fallback.structuredContent).toEqual({
      runId: "run-123",
      orgId: ORG_A,
      reportYear: 2026,
      status: "queued",
      monthsCovered: 13,
      requiresConfirmation: true,
    });

    const descriptor = initialTaskDescriptor("run-123", "Queued");
    expect(descriptor.status).toBe("working");
    expect(descriptor.statusMessage).toBe("Queued");
    expect(typeof descriptor.pollIntervalMs).toBe("number");
    expect(descriptor.ttlMs).toBeNull();
    expect("ttl" in descriptor).toBe(false);
    expect("pollInterval" in descriptor).toBe(false);
  });
});
