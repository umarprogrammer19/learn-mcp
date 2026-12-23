import { useCallback, useEffect } from "react";
import { AlertBanner, Badge, EmptyState, LoadingRows, WidgetShell, formatMoney } from "../shared/ui";
import { useMcpWidget } from "../shared/useMcpWidget";

export type TaskStatusValue = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface TaskReportSummary {
  totalOrders: number;
  totalUnits: number;
  totalRevenue: string;
  byMonth?: Array<{ month: string; orders: number; units: number; revenue: string }>;
  topProducts?: Array<{ productId: string; productName: string; units: number; revenue: string }>;
  topCustomers?: Array<{ customerId: string; customerName: string; orders: number; revenue: string }>;
}

/**
 * The widget's data. The first paint comes from `generate_sales_report`'s
 * `structuredContent` (runId, size and the task handle); later paints come from
 * polling the fallback `get_report_status` tool, which is why almost every field
 * is optional. The widget uses the plain status tool rather than `tasks/get`
 * because a sandboxed widget can only call tools, not arbitrary MCP methods.
 */
export interface TaskStatusPayload extends Record<string, unknown> {
  runId: string;
  orgId?: string;
  reportYear?: number;
  status?: string;
  taskStatus?: TaskStatusValue;
  currentStep?: string;
  workflowState?: string | null;
  plan?: {
    rangeStart: string;
    rangeEnd: string;
    monthsCovered: number;
    requiresConfirmation: boolean;
  } | null;
  summary?: TaskReportSummary | null;
  refusalReason?: string | null;
  errorMessage?: string | null;
  monthsCovered?: number;
  requiresConfirmation?: boolean;
  task?: {
    taskId: string;
    status: TaskStatusValue;
    statusMessage?: string;
    pollIntervalMs?: number;
  };
}

const POLL_INTERVAL_MS = 2500;

/** Ordered workflow milestones, for the progress bar. */
const PROGRESS_STEPS = [
  "Queued",
  "Starting",
  "Size confirmation",
  "Aggregating sales",
  "Admin approval",
  "Publishing",
  "Published",
] as const;

/** Maps each report `current_step` onto a milestone index. */
const STEP_INDEX: Record<string, number> = {
  queued: 0,
  "init-report-record": 1,
  "mark-awaiting-confirmation": 2,
  "wait-for-size-confirmation": 2,
  "awaiting-size-confirmation": 2,
  "resolve-size-confirmation": 3,
  "load-and-summarize-sales": 3,
  "mark-awaiting-approval": 4,
  "wait-for-admin-approval": 4,
  awaiting_approval: 4,
  "verify-authority-and-publish": 5,
  published: 6,
  cancelled: 6,
};

function resolveStatus(data: TaskStatusPayload | null): TaskStatusValue {
  if (!data) return "working";
  return data.taskStatus ?? data.task?.status ?? "working";
}

const STATUS_LABEL: Record<TaskStatusValue, string> = {
  working: "Working",
  input_required: "Needs confirmation",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

const STATUS_TONE: Record<TaskStatusValue, "neutral" | "accent" | "teal" | "success"> = {
  working: "accent",
  input_required: "teal",
  completed: "success",
  failed: "neutral",
  cancelled: "neutral",
};

function isTerminal(status: TaskStatusValue): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function describeOutcome(data: TaskStatusPayload): string {
  if (data.taskStatus === "cancelled") return data.refusalReason ?? "This task was cancelled.";
  if (data.taskStatus === "failed") {
    return data.errorMessage ?? data.refusalReason ?? "The report task failed.";
  }
  return data.task?.statusMessage ?? "Waiting for the next update.";
}

export function TaskStatusView({
  data,
  loading,
  busy,
  error,
  safeAreaInsets,
  onDismissError,
  onRefresh,
}: {
  data: TaskStatusPayload | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  safeAreaInsets?: { top?: number; right?: number; bottom?: number; left?: number };
  onDismissError?: () => void;
  onRefresh?: () => void;
}) {
  const status = resolveStatus(data);
  const terminal = isTerminal(status);
  const stepIndex = data?.currentStep ? (STEP_INDEX[data.currentStep] ?? 0) : 0;
  const pct = Math.round((stepIndex / (PROGRESS_STEPS.length - 1)) * 100);
  const months = data?.plan?.monthsCovered ?? data?.monthsCovered;
  const summary = data?.summary ?? null;

  return (
    <WidgetShell
      title="Sales Report Task"
      subtitle={data?.runId ? `Run ${data.runId}` : "Long-running sales report"}
      badge={<Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>}
      safeAreaInsets={safeAreaInsets}
      actions={
        <button type="button" className="wk-btn" disabled={busy || !onRefresh} onClick={onRefresh}>
          Refresh
        </button>
      }
    >
      {error ? <AlertBanner tone="error" message={error} onDismiss={onDismissError} /> : null}

      {loading || !data ? (
        <LoadingRows rows={4} />
      ) : (
        <>
          <div className="wk-kpis">
            <div className="wk-kpi">
              <div className="wk-kpi-label">Report year</div>
              <div className="wk-kpi-value">{data.reportYear ?? "—"}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Months covered</div>
              <div className="wk-kpi-value">{months ?? "—"}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Current step</div>
              <div className="wk-kpi-value" style={{ fontSize: 14 }}>
                {data.currentStep ?? "—"}
              </div>
            </div>
          </div>

          <div
            style={{
              padding: "12px 14px",
              borderRadius: "var(--wk-radius-sm)",
              border: "1px solid var(--wk-border)",
              background: "var(--wk-bg)",
            }}
          >
            <div style={{ fontSize: 12, color: "var(--wk-text-subtle)", marginBottom: 10 }}>
              {describeOutcome(data)}
            </div>
            <div
              style={{
                height: 10,
                borderRadius: 999,
                background: "var(--wk-surface-muted)",
                overflow: "hidden",
              }}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-label="Report progress"
            >
              <div
                style={{
                  width: `${Math.max(pct, status === "working" ? 6 : 0)}%`,
                  height: "100%",
                  borderRadius: 999,
                  background: terminal && status !== "completed"
                    ? "var(--wk-text-subtle)"
                    : "linear-gradient(90deg, var(--wk-accent), var(--wk-teal))",
                  transition: "width 300ms ease",
                }}
              />
            </div>
            <ol
              style={{
                listStyle: "none",
                margin: "12px 0 0",
                padding: 0,
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
                gap: 6,
                fontSize: 11.5,
              }}
            >
              {PROGRESS_STEPS.map((label, idx) => {
                const done = idx < stepIndex || (idx === stepIndex && status === "completed");
                const current = idx === stepIndex && !terminal;
                return (
                  <li
                    key={label}
                    style={{
                      color: done || current ? "var(--wk-text)" : "var(--wk-text-subtle)",
                      fontWeight: current ? 650 : 500,
                    }}
                  >
                    {done ? "✓ " : current ? "• " : "○ "}
                    {label}
                  </li>
                );
              })}
            </ol>
          </div>

          {status === "input_required" ? (
            <AlertBanner
              tone="success"
              message={
                months
                  ? `This report covers ${months} months of orders. Answer the confirmation in chat to continue.`
                  : "This report needs your confirmation. Answer it in chat to continue."
              }
            />
          ) : null}

          {status === "completed" && summary ? (
            <>
              <div className="wk-kpis">
                <div className="wk-kpi">
                  <div className="wk-kpi-label">Total revenue</div>
                  <div className="wk-kpi-value">{formatMoney(summary.totalRevenue)}</div>
                </div>
                <div className="wk-kpi">
                  <div className="wk-kpi-label">Orders</div>
                  <div className="wk-kpi-value">{summary.totalOrders}</div>
                </div>
                <div className="wk-kpi">
                  <div className="wk-kpi-label">Units</div>
                  <div className="wk-kpi-value">{summary.totalUnits}</div>
                </div>
              </div>

              {summary.byMonth && summary.byMonth.length > 0 ? (
                <div className="wk-table-wrap">
                  <table className="wk-table">
                    <thead>
                      <tr>
                        <th scope="col">Month</th>
                        <th scope="col" className="wk-num">Orders</th>
                        <th scope="col" className="wk-num">Units</th>
                        <th scope="col" className="wk-num">Revenue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.byMonth.map((row) => (
                        <tr key={row.month}>
                          <td className="wk-mono">{row.month}</td>
                          <td className="wk-num">{row.orders}</td>
                          <td className="wk-num">{row.units}</td>
                          <td className="wk-num">{formatMoney(row.revenue)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </>
          ) : null}

          {status === "completed" && !summary ? (
            <EmptyState
              title="Report published"
              description="The report finished publishing, but no summary was stored for this run."
            />
          ) : null}
        </>
      )}
    </WidgetShell>
  );
}

export function TaskStatusApp({ initialData }: { initialData?: TaskStatusPayload }) {
  const { isConnected, data, setData, busy, error, setError, safeAreaInsets, callTool } =
    useMcpWidget<TaskStatusPayload>("TaskStatus");

  const activeData = data ?? initialData ?? null;
  const runId = activeData?.runId ?? null;
  const status = resolveStatus(activeData);
  const terminal = isTerminal(status);

  const refresh = useCallback(async () => {
    if (!runId) return;
    const next = await callTool<TaskStatusPayload>("get_report_status", { runId });
    if (next) setData({ ...next, runId });
  }, [callTool, runId, setData]);

  // Poll while the task is still runnable. `taskStatus` drives the loop, so a
  // finished, failed or cancelled report stops asking.
  useEffect(() => {
    if (!runId || terminal || !isConnected) return;
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      void refresh();
    };
    tick();
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [runId, terminal, isConnected, refresh]);

  return (
    <TaskStatusView
      data={activeData}
      loading={!activeData && !isConnected}
      busy={busy}
      error={error}
      safeAreaInsets={safeAreaInsets}
      onDismissError={() => setError(null)}
      onRefresh={() => void refresh()}
    />
  );
}
