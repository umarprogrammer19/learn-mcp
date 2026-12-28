import { sanitizeAuditMetadata } from "./audit";
import { collectKnownSecrets, redactSecrets } from "./security";

export type LogLevel = "info" | "warn" | "error";

export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  requestId?: string;
  cfRay?: string;
  orgId?: string;
  userId?: string;
}

export interface StructuredLogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  requestId?: string;
  cfRay?: string;
  orgId?: string;
  userId?: string;
  tool?: string;
  outcome?: string;
  durationMs?: number;
  errorType?: string;
  attrs?: Record<string, unknown>;
}

export type LogSink = (entry: StructuredLogEntry) => void;

const defaultLogSink: LogSink = (entry) => {
  const line = JSON.stringify(entry);
  if (entry.level === "error") console.error(line);
  else if (entry.level === "warn") console.warn(line);
  else console.info(line);
};

let activeSink: LogSink = defaultLogSink;

export function setObservabilitySink(sink: LogSink | null): void {
  activeSink = sink ?? defaultLogSink;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseTraceparent(header: string | null | undefined): {
  traceId: string;
  parentSpanId: string;
} | null {
  if (!header) return null;
  const match = header.trim().match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i);
  if (!match) return null;
  const traceId = match[1]!.toLowerCase();
  const parentSpanId = match[2]!.toLowerCase();
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
  return { traceId, parentSpanId };
}

export function formatTraceparent(ctx: Pick<TraceContext, "traceId" | "spanId">): string {
  return `00-${ctx.traceId}-${ctx.spanId}-01`;
}

export function createTraceContext(options?: {
  traceparent?: string | null;
  requestId?: string;
  cfRay?: string;
  orgId?: string;
  userId?: string;
}): TraceContext {
  const parsed = parseTraceparent(options?.traceparent);
  const cfRay = options?.cfRay?.trim() || undefined;
  return {
    traceId: parsed?.traceId ?? randomHex(16),
    spanId: randomHex(8),
    ...(parsed?.parentSpanId ? { parentSpanId: parsed.parentSpanId } : {}),
    requestId: options?.requestId?.trim() || crypto.randomUUID(),
    ...(cfRay ? { cfRay } : {}),
    ...(options?.orgId ? { orgId: options.orgId } : {}),
    ...(options?.userId ? { userId: options.userId } : {}),
  };
}

export function childTraceContext(
  parent: TraceContext,
  overrides?: Partial<Pick<TraceContext, "orgId" | "userId" | "requestId" | "cfRay">>,
): TraceContext {
  return {
    traceId: parent.traceId,
    spanId: randomHex(8),
    parentSpanId: parent.spanId,
    requestId: overrides?.requestId ?? parent.requestId,
    cfRay: overrides?.cfRay ?? parent.cfRay,
    orgId: overrides?.orgId ?? parent.orgId,
    userId: overrides?.userId ?? parent.userId,
  };
}

export function emitStructuredLog(
  level: LogLevel,
  event: string,
  fields: {
    env?: Partial<Cloudflare.Env>;
    trace?: Partial<TraceContext>;
    tool?: string;
    outcome?: string;
    durationMs?: number;
    error?: unknown;
    attrs?: Record<string, unknown>;
  } = {},
): StructuredLogEntry {
  const knownSecrets = collectKnownSecrets(fields.env);
  const safeAttrs = sanitizeAuditMetadata(fields.attrs, knownSecrets);
  const errorType =
    fields.error instanceof Error
      ? redactSecrets(fields.error.name || "Error", knownSecrets)
      : fields.error
        ? "Error"
        : undefined;

  const entry: StructuredLogEntry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(fields.trace?.traceId ? { traceId: fields.trace.traceId } : {}),
    ...(fields.trace?.spanId ? { spanId: fields.trace.spanId } : {}),
    ...(fields.trace?.parentSpanId ? { parentSpanId: fields.trace.parentSpanId } : {}),
    ...(fields.trace?.requestId ? { requestId: fields.trace.requestId } : {}),
    ...(fields.trace?.cfRay ? { cfRay: fields.trace.cfRay } : {}),
    ...(fields.trace?.orgId ? { orgId: fields.trace.orgId } : {}),
    ...(fields.trace?.userId ? { userId: fields.trace.userId } : {}),
    ...(fields.tool ? { tool: fields.tool } : {}),
    ...(fields.outcome ? { outcome: fields.outcome } : {}),
    ...(fields.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(fields.durationMs)) } : {}),
    ...(errorType ? { errorType } : {}),
    ...(Object.keys(safeAttrs).length > 0 ? { attrs: safeAttrs } : {}),
  };

  activeSink(entry);
  return entry;
}

/**
 * Executes `fn` inside a child span, emitting a structured JSON span record
 * on completion or error without exposing secrets or PII.
 */
export async function withSpan<T>(
  spanName: string,
  parent: TraceContext,
  fn: (spanCtx: TraceContext) => Promise<T>,
  options?: {
    env?: Partial<Cloudflare.Env>;
    tool?: string;
    attrs?: Record<string, unknown>;
  },
): Promise<T> {
  const spanCtx = childTraceContext(parent);
  const startedAt = Date.now();
  try {
    const result = await fn(spanCtx);
    emitStructuredLog("info", "span.end", {
      env: options?.env,
      trace: spanCtx,
      tool: options?.tool,
      outcome: "ok",
      durationMs: Date.now() - startedAt,
      attrs: { span: spanName, ...options?.attrs },
    });
    return result;
  } catch (error) {
    emitStructuredLog("error", "span.end", {
      env: options?.env,
      trace: spanCtx,
      tool: options?.tool,
      outcome: "error",
      durationMs: Date.now() - startedAt,
      error,
      attrs: { span: spanName, ...options?.attrs },
    });
    throw error;
  }
}
