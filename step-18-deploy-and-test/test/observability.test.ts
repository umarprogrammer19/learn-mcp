import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import { handleEventsBatch } from "../src/events";
import { handleOrderImportsBatch } from "../src/imports";
import { createProtectedMcpHandler } from "../src/index";
import {
  childTraceContext,
  createTraceContext,
  emitStructuredLog,
  formatTraceparent,
  parseTraceparent,
  setObservabilitySink,
  withSpan,
  type StructuredLogEntry,
} from "../src/observability";
import type { SqlQueryExecutor } from "../src/sales-queries";
import { signTestAccessToken } from "./auth-helpers";
import { connectMcpTestClient } from "./helpers/mcp-harness";
import { seedAuthUser } from "./helpers/report-harness";

afterEach(() => {
  setObservabilitySink(null);
});

describe("observability & structured logging", () => {
  it("parses W3C traceparent headers and links child spans", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const remoteSpanId = "00f067aa0ba902b7";
    const parsed = parseTraceparent(`00-${traceId}-${remoteSpanId}-01`);
    expect(parsed).toEqual({ traceId, parentSpanId: remoteSpanId });

    expect(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("invalid-header")).toBeNull();

    const root = createTraceContext({
      traceparent: `00-${traceId}-${remoteSpanId}-01`,
      requestId: "req-123",
      orgId: "org-1",
      userId: "user-1",
    });
    expect(root.traceId).toBe(traceId);
    expect(root.parentSpanId).toBe(remoteSpanId);
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(formatTraceparent(root)).toBe(`00-${traceId}-${root.spanId}-01`);

    const child = childTraceContext(root);
    expect(child.traceId).toBe(root.traceId);
    expect(child.parentSpanId).toBe(root.spanId);
    expect(child.spanId).not.toBe(root.spanId);
    expect(child.requestId).toBe("req-123");
    expect(child.orgId).toBe("org-1");
    expect(child.userId).toBe("user-1");
  });

  it("records span.end for successful and failing spans and rethrows errors", async () => {
    const logs: StructuredLogEntry[] = [];
    setObservabilitySink((entry) => logs.push(entry));

    const root = createTraceContext({ requestId: "req-span", orgId: "org-span", userId: "user-span" });
    const value = await withSpan("neon.forTenant", root, async (spanCtx) => {
      expect(spanCtx.traceId).toBe(root.traceId);
      expect(spanCtx.parentSpanId).toBe(root.spanId);
      return 42;
    }, { tool: "list_orders", attrs: { operation: "listOrders" } });

    expect(value).toBe(42);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "info",
      event: "span.end",
      traceId: root.traceId,
      parentSpanId: root.spanId,
      requestId: "req-span",
      orgId: "org-span",
      userId: "user-span",
      tool: "list_orders",
      outcome: "ok",
      attrs: { span: "neon.forTenant", operation: "listOrders" },
    });
    expect(typeof logs[0].durationMs).toBe("number");

    class UpstreamFailure extends Error {
      override name = "UpstreamFailure";
    }
    await expect(
      withSpan("queue.batch", root, async () => {
        throw new UpstreamFailure("failed with Bearer super-secret-token-value");
      }),
    ).rejects.toThrow(UpstreamFailure);

    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({
      level: "error",
      event: "span.end",
      traceId: root.traceId,
      parentSpanId: root.spanId,
      outcome: "error",
      errorType: "UpstreamFailure",
      attrs: { span: "queue.batch" },
    });
    expect(JSON.stringify(logs[1])).not.toContain("super-secret-token-value");
  });

  it("redacts sensitive keys, bearer tokens, postgres URLs, and env secrets", () => {
    const logs: StructuredLogEntry[] = [];
    setObservabilitySink((entry) => logs.push(entry));

    const fakeEnv = {
      BETTER_AUTH_SECRET: "ba-secret-do-not-leak-12345678",
      REQUEST_STATE_SECRET: "rs-secret-do-not-leak-87654321",
    } as Partial<Cloudflare.Env>;

    emitStructuredLog("warn", "mcp.tool.call", {
      env: fakeEnv,
      trace: createTraceContext({ requestId: "req-redact", orgId: "org-r", userId: "user-r" }),
      tool: "create_order",
      outcome: "ok",
      error: new Error(
        "Connect postgres://user:pass@ep-cool.neon.tech/neondb failed with Bearer abc.def.ghi and ba-secret-do-not-leak-12345678",
      ),
      attrs: {
        email: "alice@example.com",
        csv: "a,b,c",
        confirmationToken: "tok-123",
        webhookUrl: "https://hooks.example.com/secret",
        note: "Bearer xyz987 rs-secret-do-not-leak-87654321",
        safeCount: 3,
      },
    });

    expect(logs).toHaveLength(1);
    const serialized = JSON.stringify(logs[0]);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("a,b,c");
    expect(serialized).not.toContain("tok-123");
    expect(serialized).not.toContain("hooks.example.com");
    expect(serialized).not.toContain("ba-secret-do-not-leak-12345678");
    expect(serialized).not.toContain("rs-secret-do-not-leak-87654321");
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).not.toContain("xyz987");
    expect(serialized).not.toContain("ep-cool.neon.tech");
    expect(logs[0].attrs).toMatchObject({
      safeCount: 3,
    });
    expect(String(logs[0].attrs?.note)).toContain("[REDACTED]");
  });

  it("emits correlated structured logs across an MCP tool call and auth denial", async () => {
    const logs: StructuredLogEntry[] = [];
    setObservabilitySink((entry) => logs.push(entry));

    const orgId = "org-obs-1";
    const userId = "user-obs-1";
    await seedAuthUser({
      orgId,
      name: "Observability Org",
      slug: "obs-org-1",
      tier: "shared",
      userId,
      email: "obs@example.test",
      role: "admin",
    });

    const queryExecutor: SqlQueryExecutor = async () => [
      {
        org_id: orgId,
        sales_targets: "Q4 target $50k",
        product_terms: "Standard",
        sign_off_steps: "Manager",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];

    const { client, close } = await connectMcpTestClient({
      userId,
      orgId,
      queryExecutor,
    });

    try {
      const playbookResult = await client.callTool({
        name: "update_company_playbook",
        arguments: {
          salesTargets: "Q4 target $50k",
          productTerms: "Standard enterprise terms",
          signOffSteps: "Manager review required",
        },
      });
      expect(playbookResult.isError).not.toBe(true);
    } finally {
      await close();
    }

    const spanLog = logs.find((entry) => entry.event === "span.end" && entry.attrs?.span === "neon.forTenant");
    const toolLog = logs.find(
      (entry) => entry.event === "mcp.tool.call" && entry.tool === "update_company_playbook",
    );
    expect(spanLog).toBeDefined();
    expect(toolLog).toBeDefined();
    expect(spanLog?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(spanLog?.traceId).toBe(toolLog?.traceId);
    expect(spanLog?.orgId).toBe(orgId);
    expect(spanLog?.userId).toBe(userId);
    expect(spanLog?.outcome).toBe("ok");
    expect(toolLog?.orgId).toBe(orgId);
    expect(toolLog?.userId).toBe(userId);
    expect(toolLog?.outcome).toBe("success");

    logs.length = 0;
    const auth = createAuth(env);
    const issuer = getAuthBaseURL(env);
    const resource = getMcpResource(env);
    const invalidClaimsToken = await signTestAccessToken({
      sub: "",
      orgId,
    });
    const protectedHandler = createProtectedMcpHandler(auth, issuer, resource, async () => new Response("ok"));
    const deniedResp = await protectedHandler(
      new Request(`${issuer}/mcp`, {
        method: "POST",
        headers: {
          Host: new URL(resource).host,
          Authorization: `Bearer ${invalidClaimsToken}`,
          traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        },
      }),
    );
    expect(deniedResp.status).toBe(401);

    const authDeniedLog = logs.find((entry) => entry.event === "mcp.auth.denied");
    expect(authDeniedLog).toMatchObject({
      level: "warn",
      event: "mcp.auth.denied",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      outcome: "denied",
    });
    expect(JSON.stringify(authDeniedLog)).not.toContain(invalidClaimsToken);
  });

  it("propagates valid incoming traceparent and cf-ray into tool and database logs and falls back on invalid headers", async () => {
    const logs: StructuredLogEntry[] = [];
    setObservabilitySink((entry) => logs.push(entry));

    const orgId = "org-obs-prop";
    const userId = "user-obs-prop";
    await seedAuthUser({
      orgId,
      name: "Trace Propagation Org",
      slug: "trace-prop-org",
      tier: "shared",
      userId,
      email: "prop@example.test",
      role: "admin",
    });

    const queryExecutor: SqlQueryExecutor = async () => [
      {
        org_id: orgId,
        sales_targets: "Q1 target",
        product_terms: "Standard",
        sign_off_steps: "Manager",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];

    const incomingTraceId = "11112222333344445555666677778888";
    const incomingRay = "8f1234567890abcd-SIN";
    const { client, close } = await connectMcpTestClient({
      userId,
      orgId,
      queryExecutor,
      headers: {
        traceparent: `00-${incomingTraceId}-9999aaaabbbbcccc-01`,
        "cf-ray": incomingRay,
      },
    });

    try {
      const okRes = await client.callTool({
        name: "update_company_playbook",
        arguments: {
          salesTargets: "Q1 target",
          productTerms: "Standard",
          signOffSteps: "Manager",
        },
      });
      expect(okRes.isError).not.toBe(true);
    } finally {
      await close();
    }

    const spanLog = logs.find((entry) => entry.event === "span.end" && entry.attrs?.span === "neon.forTenant");
    const toolLog = logs.find(
      (entry) => entry.event === "mcp.tool.call" && entry.tool === "update_company_playbook",
    );
    expect(spanLog).toMatchObject({
      traceId: incomingTraceId,
      cfRay: incomingRay,
      orgId,
      userId,
    });
    expect(toolLog).toMatchObject({
      traceId: incomingTraceId,
      cfRay: incomingRay,
      orgId,
      userId,
      outcome: "success",
    });
    expect(spanLog?.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(toolLog?.requestId).toBe(spanLog?.requestId);
    expect(toolLog?.requestId).not.toBe(incomingRay);

    // Denied tool call with limited scopes must still correlate on the same incoming traceparent/cf-ray
    logs.length = 0;
    const deniedClient = await connectMcpTestClient({
      userId,
      orgId,
      scopes: ["orders:read"],
      queryExecutor,
      headers: {
        traceparent: `00-${incomingTraceId}-9999aaaabbbbcccc-01`,
        "cf-ray": incomingRay,
      },
    });
    try {
      const deniedRes = await deniedClient.client.callTool({
        name: "remove_member",
        arguments: { memberUserId: "member-1", confirmationToken: "tok" },
      });
      expect(deniedRes.isError).toBe(true);
    } finally {
      await deniedClient.close();
    }
    const deniedToolLog = logs.find(
      (entry) =>
        (entry.event === "mcp.tool.call" || entry.event === "mcp.tool.denied") &&
        entry.tool === "remove_member",
    );
    expect(deniedToolLog).toMatchObject({
      traceId: incomingTraceId,
      cfRay: incomingRay,
      outcome: "denied",
    });
    expect(deniedToolLog?.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(deniedToolLog?.requestId).not.toBe(incomingRay);

    // Invalid traceparent falls back to a fresh 32-hex traceId while preserving cf-ray as correlation only
    logs.length = 0;
    const fallbackClient = await connectMcpTestClient({
      userId,
      orgId,
      queryExecutor,
      headers: {
        traceparent: "not-a-valid-traceparent",
        "cf-ray": "ray-fallback-01",
      },
    });
    try {
      await fallbackClient.client.callTool({
        name: "update_company_playbook",
        arguments: {
          salesTargets: "Q1 target",
          productTerms: "Standard",
          signOffSteps: "Manager",
        },
      });
    } finally {
      await fallbackClient.close();
    }
    const fallbackLog = logs.find(
      (entry) => entry.event === "mcp.tool.call" && entry.tool === "update_company_playbook",
    );
    expect(fallbackLog?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(fallbackLog?.traceId).not.toBe(incomingTraceId);
    expect(fallbackLog?.cfRay).toBe("ray-fallback-01");
    expect(fallbackLog?.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fallbackLog?.requestId).not.toBe("ray-fallback-01");
  });

  it("routes invalid queue payloads through structured logging without exposing raw payloads or secrets", async () => {
    const logs: StructuredLogEntry[] = [];
    setObservabilitySink((entry) => logs.push(entry));

    const acked: string[] = [];
    await handleEventsBatch(
      {
        queue: "learn-mcp-step-18-events",
        messages: [
          {
            id: "evt-bad-1",
            timestamp: new Date(),
            attempts: 1,
            body: { bad: "Bearer secret-event-token", webhookUrl: "https://hooks.example.com/secret" },
            ack: () => acked.push("evt-bad-1"),
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<never>,
      env,
      { notifier: { resourcesChanged: () => undefined, promptsChanged: () => undefined, toolsChanged: () => undefined, resourceUpdated: () => undefined } },
    );

    await handleOrderImportsBatch(
      {
        queue: "learn-mcp-step-18-order-imports",
        messages: [
          {
            id: "imp-bad-1",
            timestamp: new Date(),
            attempts: 1,
            body: { dsn: "postgres://user:pass@ep-bad.neon.tech/neondb" },
            ack: () => acked.push("imp-bad-1"),
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<never>,
      env,
    );

    expect(acked).toEqual(["evt-bad-1", "imp-bad-1"]);
    const eventErr = logs.find((entry) => entry.event === "queue.events.invalid_message");
    const importErr = logs.find((entry) => entry.event === "queue.imports.invalid_message");
    expect(eventErr).toMatchObject({ level: "error", event: "queue.events.invalid_message" });
    expect(importErr).toMatchObject({ level: "error", event: "queue.imports.invalid_message" });
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain("secret-event-token");
    expect(serialized).not.toContain("hooks.example.com");
    expect(serialized).not.toContain("ep-bad.neon.tech");
  });
});
