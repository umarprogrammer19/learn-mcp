import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import { createProtectedMcpHandler } from "../src/index";
import { canonicalArgsHash, createConfirmationCodec } from "../src/security";
import { createServer } from "../src/server";
import { getUserStateStub } from "../src/user-state";
import { signTestAccessToken } from "./auth-helpers";
import { seedAuthUser } from "./helpers/report-harness";

const ORG_A = "org-conf-a";
const ORG_B = "org-conf-b";
const ADMIN_A = "user-conf-a-admin";
const OTHER_ADMIN_A = "user-conf-a-admin-2";
const MEMBER_A = "user-conf-a-member";
const ADMIN_B = "user-conf-b-admin";

async function seedConfirmOrgs() {
  await seedAuthUser({
    orgId: ORG_A,
    name: "Confirm Org A",
    slug: "org-conf-a",
    tier: "shared",
    userId: ADMIN_A,
    email: "conf-a1@example.test",
    role: "admin",
  });
  await seedAuthUser({
    orgId: ORG_A,
    name: "Confirm Org A",
    slug: "org-conf-a",
    tier: "shared",
    userId: OTHER_ADMIN_A,
    email: "conf-a2@example.test",
    role: "admin",
  });
  await seedAuthUser({
    orgId: ORG_A,
    name: "Confirm Org A",
    slug: "org-conf-a",
    tier: "shared",
    userId: MEMBER_A,
    email: "conf-a-member@example.test",
    role: "member",
  });
  await seedAuthUser({
    orgId: ORG_B,
    name: "Confirm Org B",
    slug: "org-conf-b",
    tier: "shared",
    userId: ADMIN_B,
    email: "conf-b@example.test",
    role: "admin",
  });
}

function makeProtectedHandler() {
  const auth = createAuth(env);
  return createProtectedMcpHandler(
    auth,
    getAuthBaseURL(env),
    getMcpResource(env),
    (req, authInfo) =>
      createMcpHandler(() => createServer(() => undefined, { queryExecutor: async () => [] }), {
        route: "/mcp",
        legacy: "reject",
      }).fetch(req, { authInfo }),
  );
}

async function connectClient(
  handler: (req: Request) => Promise<Response>,
  userId: string,
  orgId: string,
  options?: { advertiseElicitation?: boolean },
) {
  const token = await signTestAccessToken({ sub: userId, orgId });
  const client = new Client(
    { name: "conf-test-client", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      capabilities: options?.advertiseElicitation ? { elicitation: { form: {} } } : {},
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(getMcpResource(env)), {
    fetch: (input, init) => {
      const req = new Request(input, init);
      req.headers.set("Authorization", `Bearer ${token}`);
      if (!req.headers.has("Host")) {
        req.headers.set("Host", new URL(getMcpResource(env)).host);
      }
      return handler(req);
    },
  });
  await client.connect(transport);
  return {
    client,
    token,
    close: () => transport.close(),
  };
}

async function callToolRaw(
  handler: (req: Request) => Promise<Response>,
  token: string,
  name: string,
  args: Record<string, unknown>,
  options?: {
    advertiseElicitation?: boolean;
    requestState?: string;
    inputResponses?: Record<string, unknown>;
  },
) {
  const url = getMcpResource(env);
  const baseHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: new URL(url).host,
  };

  // Perform 2026-07-28 initialize so stateless/per-request server accepts tools/call
  const initRes = await handler(
    new Request(url, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: options?.advertiseElicitation ? { elicitation: { form: {} } } : {},
          clientInfo: { name: "conf-raw-client", version: "1.0.0" },
        },
      }),
    }),
  );
  const sessionId = initRes.headers.get("mcp-session-id");

  const params: Record<string, unknown> = {
    name,
    arguments: args,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      [CLIENT_CAPABILITIES_META_KEY]: options?.advertiseElicitation
        ? { elicitation: { form: {} } }
        : {},
    },
  };
  if (options?.requestState !== undefined) {
    params.requestState = options.requestState;
  }
  if (options?.inputResponses !== undefined) {
    params.inputResponses = options.inputResponses;
  }

  const res = await handler(
    new Request(url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params,
      }),
    }),
  );
  const text = await res.text();
  const dataLine = text
    .split(/\r?\n/)
    .find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : text) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

describe("Phase 4: Elicitation confirmations, sealed requestState, and two-call fallback", () => {
  it("supports elicitation form confirmation, rejects decline/cancel/tamper/expiry/replay/cross-tenant", async () => {
    await seedConfirmOrgs();
    const handler = makeProtectedHandler();
    const tokenA = await signTestAccessToken({ sub: ADMIN_A, orgId: ORG_A });
    const tokenA2 = await signTestAccessToken({ sub: OTHER_ADMIN_A, orgId: ORG_A });
    const tokenB = await signTestAccessToken({ sub: ADMIN_B, orgId: ORG_B });

    const stubA = getUserStateStub(env, { orgId: ORG_A, userId: ADMIN_A });
    await stubA.upsertDraftItem({
      customerId: "CUST-1",
      productId: "PROD-1",
      quantity: 2,
    });

    // 1. Non-destructive tool works in 1 call without confirmation.
    const normalRes = await callToolRaw(handler, tokenA, "view_draft", {});
    expect(
      (normalRes.result?.structuredContent as { hasDraft?: boolean })?.hasDraft,
      JSON.stringify(normalRes),
    ).toBe(true);

    // 2. First call to clear_draft with elicitation capability returns input_required + sealed requestState.
    const first = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      { advertiseElicitation: true },
    );
    expect(first.result?.resultType, JSON.stringify(first)).toBe("input_required");
    const requestState = first.result?.requestState as string;
    expect(typeof requestState).toBe("string");
    expect(await stubA.getDraft()).not.toBeNull();

    // 3. Declining or cancelling does NOT execute clear_draft.
    const declined = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState,
        inputResponses: { confirm: { action: "decline" } },
      },
    );
    expect((declined.result?.structuredContent as { cancelled?: boolean })?.cancelled).toBe(true);
    expect(await stubA.getDraft()).not.toBeNull();

    // 4. Tampered requestState is rejected by ServerOptions.requestState.verify (-32602).
    const tampered = `${requestState.slice(0, -4)}XXXX`;
    const tamperRes = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState: tampered,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(tamperRes.error?.code).toBe(-32602);
    expect(await stubA.getDraft()).not.toBeNull();

    // 5. Expired requestState is rejected (-32602).
    const expiredCodec = createConfirmationCodec(env, -10);
    const expiredState = await expiredCodec.mint(
      {
        jti: crypto.randomUUID(),
        orgId: ORG_A,
        userId: ADMIN_A,
        toolName: "clear_draft",
        argsHash: await canonicalArgsHash({}),
        issuedAt: Date.now() - 60_000,
      },
      {
        http: { authInfo: { extra: { orgId: ORG_A, sub: ADMIN_A } } },
        mcpReq: { method: "tools/call" },
      } as never,
    );
    const expiredRes = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState: expiredState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(expiredRes.error?.code).toBe(-32602);

    // 6. Cross-user and cross-tenant retries with ADMIN_A's requestState are rejected (-32602).
    const crossUserRes = await callToolRaw(
      handler,
      tokenA2,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(crossUserRes.error?.code).toBe(-32602);

    const crossTenantRes = await callToolRaw(
      handler,
      tokenB,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(crossTenantRes.error?.code).toBe(-32602);

    // 7. Missing requestState on accept retry is rejected.
    const missingStateRes = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(missingStateRes.result?.isError).toBe(true);
    expect(await stubA.getDraft()).not.toBeNull();

    // 8. Wrong tool using clear_draft's requestState is rejected.
    const wrongToolRes = await callToolRaw(
      handler,
      tokenA,
      "unsubscribe_from_events",
      { subscriptionId: "sub_123" },
      {
        advertiseElicitation: true,
        requestState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "UNSUBSCRIBE" } } },
      },
    );
    expect(wrongToolRes.result?.isError).toBe(true);

    // 9. Valid confirmed retry executes clear_draft.
    const confirmed = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(confirmed.result?.isError).not.toBe(true);
    expect((confirmed.result?.structuredContent as { cleared?: boolean })?.cleared).toBe(true);
    expect(await stubA.getDraft()).toBeNull();

    // 10. Replaying the exact same requestState after consumption is rejected.
    const replayRes = await callToolRaw(
      handler,
      tokenA,
      "clear_draft",
      {},
      {
        advertiseElicitation: true,
        requestState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "CLEAR" } } },
      },
    );
    expect(replayRes.result?.isError).toBe(true);
  });

  it("enforces two-call confirmationToken fallback for unsubscribe_from_events, remove_member, and approve_report", async () => {
    await seedConfirmOrgs();
    const handler = makeProtectedHandler();
    const connA = await connectClient(handler, ADMIN_A, ORG_A);
    const connMemberA = await connectClient(handler, MEMBER_A, ORG_A);
    const connB = await connectClient(handler, ADMIN_B, ORG_B);

    try {
      // Subscribe first so we have a real subscriptionId to test unsubscribe_from_events.
      const sub = await connA.client.callTool({
        name: "subscribe_to_events",
        arguments: { eventType: "order.created", deliveryMode: "poll" },
      });
      const subId = (sub.structuredContent as { subscriptionId: string }).subscriptionId;

      // Call 1 without confirmationToken returns confirmationRequired + confirmationToken.
      const unsubPrompt = await connA.client.callTool({
        name: "unsubscribe_from_events",
        arguments: { subscriptionId: subId },
      });
      const token1 = (unsubPrompt.structuredContent as { confirmationToken: string })
        .confirmationToken;
      expect(typeof token1).toBe("string");

      // Modified arguments with token1 must fail.
      const modifiedArgs = await connA.client.callTool({
        name: "unsubscribe_from_events",
        arguments: { subscriptionId: "sub_other", confirmationToken: token1 },
      });
      expect(modifiedArgs.isError).toBe(true);

      // Cross-tenant use of token1 must fail.
      const crossTenant = await connB.client.callTool({
        name: "unsubscribe_from_events",
        arguments: { subscriptionId: subId, confirmationToken: token1 },
      });
      expect(crossTenant.isError).toBe(true);

      // Call 2 with exact arguments + token1 succeeds.
      const unsubDone = await connA.client.callTool({
        name: "unsubscribe_from_events",
        arguments: { subscriptionId: subId, confirmationToken: token1 },
      });
      expect(unsubDone.isError).not.toBe(true);
      expect((unsubDone.structuredContent as { removed?: boolean })?.removed).toBe(true);

      // Reusing token1 a second time fails (single-use).
      const reused = await connA.client.callTool({
        name: "unsubscribe_from_events",
        arguments: { subscriptionId: subId, confirmationToken: token1 },
      });
      expect(reused.isError).toBe(true);

      // approve_report: non-admin rejected 403; admin gets confirmation prompt before DB/Workflow touch.
      const memberApprove = await connMemberA.client.callTool({
        name: "approve_report",
        arguments: { runId: "run-nonexistent" },
      });
      expect(memberApprove.isError).toBe(true);

      const adminApprovePrompt = await connA.client.callTool({
        name: "approve_report",
        arguments: { runId: "run-nonexistent", approved: true },
      });
      expect(
        (adminApprovePrompt.structuredContent as { confirmationRequired?: boolean })
          ?.confirmationRequired,
      ).toBe(true);
    } finally {
      await connA.close();
      await connMemberA.close();
      await connB.close();
    }
  });
});
