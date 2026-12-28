import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { HyperdriveEnv, TenantClientFactory } from "./db";
import type { TenantContext } from "./tenant";
import {
  ReportAuthorizationError,
  ReportNotFoundError,
  ReportStateError,
  cancelReportTask,
  getReportTask,
  mapReportToTaskStatus,
  respondToReportConfirmation,
  type ReportRequestPlan,
  type ReportTaskRecord,
} from "./workflows/sales-report";

/**
 * The MCP Tasks extension, hand-rolled.
 *
 * The MCP SDK ships the Tasks *wire vocabulary* (task statuses, the
 * `tasks/get` / `tasks/cancel` method names, the task shape) but no Tasks
 * *runtime*: there is no `ext/tasks` entry point and no server helper that
 * registers the methods. So this module does what the SDK's own Skills
 * extension does — it registers the three `tasks/*` request handlers on the
 * server and advertises the extension in `capabilities.extensions` — and the
 * Cloudflare Workflow from step 13 stays the engine behind every task.
 *
 * Why the three-argument `setRequestHandler` form: `tasks/get` and
 * `tasks/cancel` reuse spec method names that the SDK recognises, and the
 * server's era gate only lets a reused-name method through when it was
 * registered with schemas (the two-argument form throws for a non-spec
 * method). Passing `{ params, result }` both satisfies that gate and types
 * the handler; the SDK does not validate a handler's return value.
 */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

/** Per-request 2026-07-28 `_meta` envelope key carrying client capabilities. */
export const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

export const TASKS_GET_METHOD = "tasks/get";
export const TASKS_UPDATE_METHOD = "tasks/update";
export const TASKS_CANCEL_METHOD = "tasks/cancel";

/** How often a client should poll `tasks/get` while a report is running. */
export const TASK_POLL_INTERVAL_MS = 2000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks whether the current 2026-07-28 request declared the Tasks extension
 * inside `extra.mcpReq.envelope["io.modelcontextprotocol/clientCapabilities"].extensions`.
 * Returns `false` when the envelope, capabilities, extensions map, or entry is
 * missing or malformed, so non-Tasks clients never receive `resultType: "task"`.
 */
export function clientSupportsTasks(extra: ServerContext | undefined): boolean {
  const envelope = extra?.mcpReq?.envelope;
  if (!isPlainObject(envelope)) return false;

  const clientCapabilities = envelope[CLIENT_CAPABILITIES_META_KEY];
  if (!isPlainObject(clientCapabilities)) return false;

  const extensions = clientCapabilities.extensions;
  if (!isPlainObject(extensions)) return false;

  if (!Object.prototype.hasOwnProperty.call(extensions, TASKS_EXTENSION_ID)) return false;
  return isPlainObject(extensions[TASKS_EXTENSION_ID]);
}

/**
 * One answer for every way a task can be missing. An unknown ID, an ID that
 * belongs to another company and an unauthenticated caller all receive this
 * exact error, so guessing a task ID reveals nothing about other companies.
 */
const TASK_NOT_FOUND_MESSAGE = "Task not found.";

const TaskStatusSchema = z.enum(["working", "input_required", "completed", "failed", "cancelled"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * A task handle in the flat 2026-07-28 (SEP-2663) vocabulary. Uses `ttlMs` and
 * `pollIntervalMs` rather than the deprecated 2025-11-25 `ttl` and
 * `pollInterval` field names.
 */
export const TaskDescriptorSchema = z.looseObject({
  taskId: z.string(),
  status: TaskStatusSchema,
  ttlMs: z.union([z.number().int().min(0), z.null()]),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  pollIntervalMs: z.number().int().min(0).optional(),
  statusMessage: z.string().optional(),
});
export type TaskDescriptor = z.infer<typeof TaskDescriptorSchema>;

/**
 * The flat 2026-07-28 (SEP-2663) `CreateTaskResult` returned when a client
 * negotiated `io.modelcontextprotocol/tasks`.
 */
export const CreateTaskResultSchema = TaskDescriptorSchema.extend({
  resultType: z.literal("task"),
});
export type CreateTaskResult = z.infer<typeof CreateTaskResultSchema>;

/**
 * An embedded elicitation request. The task carries this while it is
 * `input_required`, so a client can raise the form without a separate call.
 */
const InputRequestSchema = z.object({
  method: z.literal("elicitation/create"),
  params: z.object({
    message: z.string(),
    requestedSchema: z.record(z.string(), z.unknown()),
  }),
});

/**
 * The `tasks/get`, `tasks/cancel` and `tasks/update` result: the task handle,
 * plus the finished report, the failure, or the confirmation a client is
 * waiting for. Loose, because the server also stamps `resultType` and server
 * info onto every result.
 */
export const GetTaskResultSchema = TaskDescriptorSchema.extend({
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  inputRequests: z.record(z.string(), InputRequestSchema).optional(),
});
export type GetTaskResult = z.infer<typeof GetTaskResultSchema>;

export const GetTaskRequestParamsSchema = z.object({
  taskId: z.string().min(1).max(128),
});

export const CancelTaskRequestParamsSchema = z.object({
  taskId: z.string().min(1).max(128),
});

/**
 * One answer to an embedded elicitation request, in the shape an elicitation
 * result already uses: `action` says whether the user accepted, declined or
 * dismissed it, and `content` holds the form values.
 */
const InputResponseSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]).optional(),
  content: z.record(z.string(), z.unknown()).optional(),
});

/**
 * The answers a retried `tasks/update` carries. `inputResponses` travels inside
 * `params` on the wire, but the protocol treats it as a retry field: the SDK
 * lifts it out of `params` before dispatch and exposes it on
 * `ctx.mcpReq.inputResponses`, keyed by the identifiers the server assigned in
 * `inputRequests`. So this schema validates the value read from the context,
 * not from `params`.
 */
const InputResponsesSchema = z.record(z.string(), InputResponseSchema);

/**
 * The `tasks/update` params a handler actually sees. There is no
 * `inputResponses` field here on purpose: the SDK removes that retry field
 * before the handler runs, so it would never arrive in `params`.
 */
export const UpdateTaskRequestParamsSchema = z.object({
  taskId: z.string().min(1).max(128),
});

/** The key of the confirmation the Tasks layer asks for. */
const CONFIRMATION_KEY = "confirm";

const TASK_PROGRESS_LABELS: Record<string, string> = {
  queued: "Queued",
  "init-report-record": "Starting the report",
  "mark-awaiting-confirmation": "Awaiting size confirmation",
  "wait-for-size-confirmation": "Awaiting size confirmation",
  "resolve-size-confirmation": "Confirmation received",
  "load-and-summarize-sales": "Aggregating sales",
  "mark-awaiting-approval": "Awaiting admin approval",
  "wait-for-admin-approval": "Awaiting admin approval",
  "verify-authority-and-publish": "Publishing",
  published: "Published",
  cancelled: "Cancelled",
};

function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND_MESSAGE);
}

/**
 * Turn a report error into the wire error the client should see. A report
 * that does not exist (or belongs to another company) is always the same
 * not-found error; the ownership and state errors the report layer raises are
 * safe to pass through, because they are only reached after the company check.
 */
function rethrowAsTaskError(error: unknown): never {
  if (error instanceof ReportNotFoundError) throw taskNotFound();
  if (error instanceof ReportAuthorizationError || error instanceof ReportStateError) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
  }
  throw error;
}

/**
 * The task handle a task-creating tool returns immediately: the Workflow is
 * already running, and its status comes from `tasks/get`.
 */
export function initialTaskDescriptor(taskId: string, statusMessage?: string): TaskDescriptor {
  const now = new Date().toISOString();
  return {
    taskId,
    status: "working",
    ttlMs: null,
    createdAt: now,
    lastUpdatedAt: now,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
    statusMessage: statusMessage ?? "Working…",
  };
}

/**
 * The flat 2026-07-28 (SEP-2663) `CreateTaskResult` returned when the caller
 * negotiated `io.modelcontextprotocol/tasks`. Task fields live directly at the
 * top level rather than nested under `task` or `structuredContent.task`.
 */
export function buildReportTaskResult(started: {
  runId: string;
  orgId: string;
  reportYear: number;
  plan: ReportRequestPlan;
}): CreateTaskResult {
  const task = initialTaskDescriptor(
    started.runId,
    started.plan.requiresConfirmation
      ? "Working… you will be asked to confirm the report size."
      : undefined,
  );
  return {
    resultType: "task",
    taskId: task.taskId,
    status: task.status,
    ttlMs: task.ttlMs,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    pollIntervalMs: task.pollIntervalMs,
    statusMessage: task.statusMessage,
  };
}

/**
 * Schema for the normal `resultType: "complete"` fallback payload returned when
 * a client calls `generate_sales_report` without negotiating the Tasks extension.
 */
export const SalesReportFallbackResultSchema = z.object({
  runId: z.string(),
  orgId: z.string(),
  reportYear: z.number().int(),
  status: z.literal("queued"),
  monthsCovered: z.number().int(),
  requiresConfirmation: z.boolean(),
});

/**
 * Standard tool result returned when the caller did not negotiate
 * `io.modelcontextprotocol/tasks`. Keeps the single started Workflow running
 * without emitting `resultType: "task"`, and tells the caller to track progress
 * with `get_report_status`.
 */
export function buildReportFallbackResult(started: {
  runId: string;
  orgId: string;
  reportYear: number;
  plan: ReportRequestPlan;
}) {
  const structuredContent = {
    runId: started.runId,
    orgId: started.orgId,
    reportYear: started.reportYear,
    status: "queued" as const,
    monthsCovered: started.plan.monthsCovered,
    requiresConfirmation: started.plan.requiresConfirmation,
  };
  return {
    content: [
      {
        type: "text" as const,
        text: `Started sales report run ${started.runId} (status: queued). This client did not negotiate the Tasks extension, so track progress and fetch the result with get_report_status.`,
      },
    ],
    structuredContent,
  };
}

function buildConfirmationRequest(record: ReportTaskRecord) {
  const months = record.plan?.monthsCovered;
  const range = record.plan ? `${record.plan.rangeStart} to ${record.plan.rangeEnd}` : "more than a year";
  return {
    method: "elicitation/create" as const,
    params: {
      message: `This report covers ${months ?? "more than 12"} months of orders (${range}). Confirm you want to generate it.`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Confirm report",
            description: "Confirm that this large report should be generated.",
          },
        },
        required: [CONFIRMATION_KEY],
      },
    },
  };
}

function describeTask(record: ReportTaskRecord, status: TaskStatus): string {
  if (status === "completed") return "Report published.";
  if (status === "cancelled") return record.refusalReason ?? "Task cancelled.";
  if (status === "failed") {
    return record.errorMessage ?? record.refusalReason ?? "The report task failed.";
  }
  if (status === "input_required") {
    const months = record.plan?.monthsCovered;
    return months
      ? `This report covers ${months} months and needs your confirmation.`
      : "This report needs your confirmation.";
  }
  return TASK_PROGRESS_LABELS[record.currentStep] ?? "Working…";
}

/**
 * Build the task handle a client polls. The report row is the single source of
 * truth; this only projects it into the MCP task vocabulary.
 */
export function toTaskDescriptor(record: ReportTaskRecord): GetTaskResult {
  const status = mapReportToTaskStatus(record.status, record.currentStep);
  const createdAt = record.createdAt ?? new Date().toISOString();
  const descriptor: GetTaskResult = {
    taskId: record.runId,
    status,
    ttlMs: null,
    createdAt,
    lastUpdatedAt: record.updatedAt ?? createdAt,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
    statusMessage: describeTask(record, status),
  };

  if (status === "completed" && record.summary) {
    descriptor.result = {
      runId: record.runId,
      orgId: record.orgId,
      reportYear: record.reportYear,
      summary: record.summary,
      publishedAt: record.publishedAt,
    };
  }

  if (status === "input_required") {
    descriptor.inputRequests = { [CONFIRMATION_KEY]: buildConfirmationRequest(record) };
  }

  if (status === "failed") {
    descriptor.error = {
      code: ProtocolErrorCode.InternalError,
      message: record.errorMessage ?? record.refusalReason ?? "The report task failed.",
    };
  }

  return descriptor;
}

/**
 * Read a confirmation answer out of a `tasks/update` payload. Returns `null`
 * when the call carried no answer at all, so the caller can reject it instead
 * of treating silence as a decline.
 */
function readConfirmation(
  inputResponses: Record<string, z.infer<typeof InputResponseSchema>> | undefined,
): boolean | null {
  if (!inputResponses) return null;
  const entry = inputResponses[CONFIRMATION_KEY] ?? Object.values(inputResponses)[0];
  if (!entry) return null;
  if (entry.action === "decline" || entry.action === "cancel") return false;
  return entry.content?.[CONFIRMATION_KEY] === true;
}

export interface CreateTasksExtensionDeps {
  env: Cloudflare.Env & Partial<HyperdriveEnv>;
  /** Resolves the company and user from the verified token, once per request. */
  requireTenantContext: (extra: ServerContext | undefined) => Promise<TenantContext | null>;
  /** Injected in tests so the report store can be faked; omitted in production. */
  clientFactory?: TenantClientFactory;
}

const tasksServers = new Set<McpServer>();
const ONE_PER_SERVER = "only one Tasks extension may attach to a server";

/**
 * Registers the three `tasks/*` methods on a server and advertises the Tasks
 * extension. Mirrors the SDK's Skills extension: cheap to call, idempotent per
 * server, and it must run before the server is connected.
 */
export class TasksExtension {
  readonly #deps: CreateTasksExtensionDeps;
  readonly #attached = new Set<McpServer>();

  constructor(deps: CreateTasksExtensionDeps) {
    this.#deps = deps;
  }

  attach(mcp: McpServer): void {
    if (this.#attached.has(mcp)) return;
    if (mcp.isConnected()) throw new Error("attach tasks before connecting the server");
    if (tasksServers.has(mcp)) throw new Error(ONE_PER_SERVER);

    const server = mcp.server;
    // Fail loudly if another module already owns these methods, rather than
    // silently replacing its handler.
    server.assertCanSetRequestHandler(TASKS_GET_METHOD);
    server.assertCanSetRequestHandler(TASKS_UPDATE_METHOD);
    server.assertCanSetRequestHandler(TASKS_CANCEL_METHOD);

    server.setRequestHandler(
      TASKS_GET_METHOD,
      { params: GetTaskRequestParamsSchema, result: GetTaskResultSchema },
      (params, ctx) => this.#get(params.taskId, ctx),
    );
    server.setRequestHandler(
      TASKS_CANCEL_METHOD,
      { params: CancelTaskRequestParamsSchema, result: GetTaskResultSchema },
      (params, ctx) => this.#cancel(params.taskId, ctx),
    );
    server.setRequestHandler(
      TASKS_UPDATE_METHOD,
      { params: UpdateTaskRequestParamsSchema, result: GetTaskResultSchema },
      (params, ctx) => this.#update(params, ctx),
    );

    // Advertise under `extensions`, which merges with the Skills extension
    // instead of overwriting it. The company is never taken from the request.
    server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

    this.#attached.add(mcp);
    tasksServers.add(mcp);
  }

  async #tenant(ctx: ServerContext): Promise<TenantContext> {
    const tenant = await this.#deps.requireTenantContext(ctx);
    if (!tenant) throw taskNotFound();
    return tenant;
  }

  /** Company-scoped read: a foreign task reads as missing, so it cannot leak. */
  async #record(tenant: TenantContext, taskId: string): Promise<ReportTaskRecord> {
    const record = await getReportTask(this.#deps.env, tenant, taskId, {
      clientFactory: this.#deps.clientFactory,
    });
    if (!record) throw taskNotFound();
    return record;
  }

  async #get(taskId: string, ctx: ServerContext): Promise<GetTaskResult> {
    const tenant = await this.#tenant(ctx);
    return toTaskDescriptor(await this.#record(tenant, taskId));
  }

  /**
   * Cancelling terminates the Workflow run and records the cancellation. The
   * report layer enforces that only the task's original owner or a company
   * admin may cancel — membership of the company alone is never enough.
   */
  async #cancel(taskId: string, ctx: ServerContext): Promise<GetTaskResult> {
    const tenant = await this.#tenant(ctx);
    try {
      await cancelReportTask(this.#deps.env, tenant, taskId, {
        clientFactory: this.#deps.clientFactory,
      });
    } catch (error) {
      rethrowAsTaskError(error);
    }
    return toTaskDescriptor(await this.#record(tenant, taskId));
  }

  /**
   * Answer an `input_required` confirmation. The report layer re-checks that
   * the caller is the user who started the task and that this user is still a
   * member of the company; a user removed while it waited has the task
   * cancelled instead of continued.
   */
  async #update(
    params: z.infer<typeof UpdateTaskRequestParamsSchema>,
    ctx: ServerContext,
  ): Promise<GetTaskResult> {
    const tenant = await this.#tenant(ctx);
    // The SDK lifts the retry field `inputResponses` out of `params` before the
    // handler runs, so the answer is read from the request context.
    const lifted = InputResponsesSchema.safeParse(ctx.mcpReq.inputResponses);
    const confirmed = readConfirmation(lifted.success ? lifted.data : undefined);
    if (confirmed === null) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "A tasks/update call must carry the task's confirmation answer.",
      );
    }
    try {
      await respondToReportConfirmation(
        this.#deps.env,
        tenant,
        params.taskId,
        { confirmed },
        { clientFactory: this.#deps.clientFactory },
      );
    } catch (error) {
      rethrowAsTaskError(error);
    }
    return toTaskDescriptor(await this.#record(tenant, params.taskId));
  }
}

export function createTasksExtension(deps: CreateTasksExtensionDeps): TasksExtension {
  return new TasksExtension(deps);
}
