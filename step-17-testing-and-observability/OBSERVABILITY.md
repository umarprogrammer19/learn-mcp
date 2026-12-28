# Step 17 Observability Guide

This document describes structured logging, distributed tracing, custom spans, privacy safeguards, and Cloudflare Workers observability inspection for `learn-mcp-step-17`.

## 1. Workers Observability Configuration

`cloudflare.config.ts` enables Cloudflare Workers Logs and Tracing:

```ts
observability: {
  enabled: true,
  redactQueryString: true,
  logs: {
    enabled: true,
    invocationLogs: true,
  },
  traces: {
    enabled: true,
    headSamplingRate: 1,
  },
}
```

- `redactQueryString: true` strips query-string values from recorded request URLs so OAuth parameters or codes are never captured in Workers telemetry.
- `logs.invocationLogs: true` records per-invocation summaries alongside structured application JSON logs emitted via `console.log` / `console.warn` / `console.error`.
- `traces.headSamplingRate: 1` captures traces for every request during development and staging verification.

## 2. Structured JSON Log Schema

All structured logs are emitted by `emitStructuredLog` in `src/observability.ts` as single-line JSON objects with consistent top-level fields:

| Field | Type | Description |
| --- | --- | --- |
| `ts` | `string` | ISO-8601 UTC timestamp |
| `level` | `"info" \| "warn" \| "error"` | Log severity level |
| `event` | `string` | Dot-delimited event name (for example `mcp.tool.call`, `mcp.tool.denied`, `mcp.auth.denied`, `span.end`, `audit.write_failed`) |
| `traceId` | `string` (optional) | 32-hex W3C trace ID propagated from `traceparent` or generated per request |
| `spanId` | `string` (optional) | 16-hex span ID for the current execution scope |
| `parentSpanId` | `string` (optional) | 16-hex parent span ID when inside a child span |
| `requestId` | `string` (optional) | Per-invocation request correlation ID (generated UUID unless explicitly supplied) |
| `cfRay` | `string` (optional) | Incoming Cloudflare `cf-ray` header carried as a separate correlation attribute (never used as `requestId` or W3C `traceId`) |
| `orgId` | `string` (optional) | Verified tenant organization ID |
| `userId` | `string` (optional) | Verified user ID |
| `tool` | `string` (optional) | MCP tool name |
| `outcome` | `string` (optional) | Execution outcome (`ok`, `error`, `denied`) |
| `durationMs` | `number` (optional) | Non-negative elapsed milliseconds |
| `errorType` | `string` (optional) | Error constructor name when `error` is recorded |
| `attrs` | `object` (optional) | Sanitized, redacted event attributes |

## 3. Trace & Correlation Flow

1. Incoming HTTP requests to `/mcp` in `src/index.ts` parse the W3C `traceparent` header via `parseTraceparent` (or generate a fresh 32-hex `traceId` and 16-hex `spanId` via `createTraceContext`), attaching `cfRay` (`cf-ray` when present) and an independent generated UUID `requestId`.
2. Auth rejections in `createProtectedMcpHandler` emit `mcp.auth.denied` with that request `traceId`, `requestId`, and `cfRay`.
3. Validated requests carry `requestTrace` on `authInfo.extra` into `src/server.ts`, where `authorizeToolCall` syncs `requestTrace` before tool execution (without trusting incoming trace headers for authorization) so auth, tool, and database logs share the same `traceId`, `requestId`, and `cfRay`:
   - `runSchema`: wraps `describeSchema` in `withSpan("neon.describeSchema", ...)`.
   - `runForOrg`: wraps `forTenant` in `withSpan("neon.forTenant", ...)`.
   - `auditToolEvent`: emits `mcp.tool.call` (or `audit.write_failed` on non-success audit insert failure) carrying `traceId`, `spanId`, `requestId`, `cfRay`, `orgId`, `userId`, `tool`, `outcome`, and `durationMs`.
   - `authorizeAndAudit`: emits `mcp.tool.denied` when scope or role checks reject a tool call.
4. Queue batches in `src/index.ts` run inside `withSpan("queue.batch", ...)` with queue name and batch size attributes, and queue validation/retry errors in `src/events.ts` and `src/imports.ts` emit structured logs via `emitStructuredLog`.
5. **Async trace propagation limitation:** `EVENTS_QUEUE` consumers, `ORDER_IMPORTS_QUEUE` consumers, and `SALES_REPORT_WORKFLOW` executions currently create independent trace contexts. The originating MCP HTTP `traceId`, `requestId`, and `cfRay` are not propagated into these asynchronous executions; their logs can be correlated using available business identifiers (such as `orgId`, `userId`, `importId`, `eventId`, or `runId`), but not through end-to-end distributed trace context.
6. **Platform traces vs. application span logs:** `traces: { enabled: true }` in `cloudflare.config.ts` enables Cloudflare's platform-level Workers Tracing (HTTP, fetch, and binding spans). In application code, `withSpan` creates a child `spanId`/`parentSpanId` and emits a structured `span.end` JSON log record (`outcome: "ok"` or `"error"`, `errorType`, `durationMs`); it does **not** emit OpenTelemetry SDK spans.

## 4. Privacy & Secret Redaction Safeguards

Structured logs and span attributes pass through two layers before serialization:

1. **Key filtering (`sanitizeAuditMetadata` in `src/audit.ts`):** drops keys containing `secret`, `token`, `password`, `authorization`, `cookie`, `email`, `csv`, `body`, `payload`, `requeststate`, or `webhook`, and caps string lengths and collection sizes.
2. **Value redaction (`collectKnownSecrets` + `redactSecrets` in `src/security.ts`):** scrubs Bearer tokens, `postgres://` / `postgresql://` connection strings, and literal values of configured environment secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `CIMD_RELAY_HMAC_SECRET`, `RELAY_NONCE_STORE_SECRET`, `PASSWORD_KDF_HMAC_SECRET`, `DATABASE_URL`, `ENTERPRISE_DATABASE_URL`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`).

Customer names, raw CSV imports, request bodies, OAuth access tokens, and confirmation tokens are never logged.

## 5. Inspecting Telemetry in Cloudflare

After deploying `learn-mcp-step-17`, inspect live logs and traces using the Cloudflare CLI (`cf`):

```bash
# Tail live structured logs for the Worker
npx cf observability tail --worker learn-mcp-step-17

# Query telemetry events for the Worker using $metadata.service filter
npx cf o11y telemetry query \
  --query-id step-17-events \
  --view events \
  --timeframe-from $(( $(date +%s) * 1000 - 3600000 )) \
  --timeframe-to $(( $(date +%s) * 1000 )) \
  --parameters-filters '[{"key":"$metadata.service","type":"string","operation":"eq","value":"learn-mcp-step-17"}]'

# Query distributed traces captured by Cloudflare Workers Tracing
npx cf o11y telemetry query \
  --query-id step-17-traces \
  --view traces \
  --timeframe-from $(( $(date +%s) * 1000 - 3600000 )) \
  --timeframe-to $(( $(date +%s) * 1000 )) \
  --parameters-filters '[{"key":"$metadata.service","type":"string","operation":"eq","value":"learn-mcp-step-17"}]'
```

Filter by `traceId`, `requestId`, `orgId`, `tool`, or `event` in the Cloudflare dashboard or CLI output to trace an MCP request across auth, tool authorization, Neon tenant queries, and Queue consumers.
