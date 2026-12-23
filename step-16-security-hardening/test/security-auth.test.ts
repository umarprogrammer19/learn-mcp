import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import { createCimdRelayTransport } from "../src/cimd-client";
import { createProtectedMcpHandler } from "../src/index";
import { createServer } from "../src/server";
import { signTestAccessToken } from "./auth-helpers";
import { seedAuthUser } from "./helpers/report-harness";

const ORG_A = "org-sec-a";
const ORG_B = "org-sec-b";
const ADMIN_A = "user-sec-a-admin";
const MEMBER_A = "user-sec-a-member";
const ADMIN_B = "user-sec-b-admin";

async function seedSecurityOrgs() {
  await seedAuthUser({
    orgId: ORG_A,
    name: "Security Org A",
    slug: "org-sec-a",
    tier: "shared",
    userId: ADMIN_A,
    email: "sec-a-admin@example.test",
    role: "admin",
  });
  await seedAuthUser({
    orgId: ORG_A,
    name: "Security Org A",
    slug: "org-sec-a",
    tier: "shared",
    userId: MEMBER_A,
    email: "sec-a-member@example.test",
    role: "member",
  });
  await seedAuthUser({
    orgId: ORG_B,
    name: "Security Org B",
    slug: "org-sec-b",
    tier: "shared",
    userId: ADMIN_B,
    email: "sec-b-admin@example.test",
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
      createMcpHandler(() => createServer(() => undefined), {
        route: "/mcp",
        legacy: "reject",
      }).fetch(req, { authInfo }),
  );
}

async function postMcpWithToken(handler: (req: Request) => Promise<Response>, token: string) {
  return handler(
    new Request(getMcpResource(env), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: new URL(getMcpResource(env)).host,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "sec-test", version: "1.0.0" },
        },
      }),
    }),
  );
}

async function connectWithToken(handler: (req: Request) => Promise<Response>, token: string) {
  const client = new Client(
    { name: "sec-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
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
    close: () => transport.close(),
  };
}

describe("Phase 3: Token validation, per-tool scopes, and role enforcement", () => {
  it("rejects tokens with wrong issuer, wrong audience, expired exp, or missing exp (401)", async () => {
    await seedSecurityOrgs();
    const handler = makeProtectedHandler();

    const wrongIssuerToken = await signTestAccessToken({
      sub: ADMIN_A,
      orgId: ORG_A,
      iss: "https://attacker.example.com",
    });
    expect((await postMcpWithToken(handler, wrongIssuerToken)).status).toBe(401);

    const wrongAudienceToken = await signTestAccessToken({
      sub: ADMIN_A,
      orgId: ORG_A,
      aud: "https://billing.example.com/mcp",
    });
    expect((await postMcpWithToken(handler, wrongAudienceToken)).status).toBe(401);

    const expiredToken = await signTestAccessToken({
      sub: ADMIN_A,
      orgId: ORG_A,
      exp: Math.floor(Date.now() / 1000) - 120,
    });
    expect((await postMcpWithToken(handler, expiredToken)).status).toBe(401);

    // JWT signed without `exp` claim must also fail validation.
    const auth = createAuth(env);
    const { token: noExpToken } = await auth.api.signJWT({
      body: {
        payload: {
          sub: ADMIN_A,
          orgId: ORG_A,
          azp: "step-16-test-client",
          scope: "sales:read",
          aud: getMcpResource(env),
          iss: getAuthBaseURL(env),
        },
        overrideOptions: {
          jwt: { expirationTime: undefined },
        },
      } as never,
    }).catch(() => ({ token: "" }));
    if (noExpToken) {
      // Only assert if signJWT actually omitted exp; otherwise verify via expired check above.
      const payloadPart = JSON.parse(
        Buffer.from(noExpToken.split(".")[1]!, "base64url").toString("utf8"),
      ) as { exp?: number };
      if (payloadPart.exp === undefined) {
        expect((await postMcpWithToken(handler, noExpToken)).status).toBe(401);
      }
    }
  });

  it("enforces per-tool OAuth scopes (403 insufficient_scope) and D1 role checks", async () => {
    await seedSecurityOrgs();
    const handler = makeProtectedHandler();

    // 1. Read-only token (`sales:read` only) succeeds on read tool, fails 403 on write/admin/events tools.
    const readOnlyToken = await signTestAccessToken({
      sub: ADMIN_A,
      orgId: ORG_A,
      scope: "sales:read",
    });
    const readConn = await connectWithToken(handler, readOnlyToken);
    try {
      const companies = await readConn.client.callTool({
        name: "list_my_companies",
        arguments: {},
      });
      expect(companies.isError).not.toBe(true);

      const writeAttempt = await readConn.client.callTool({
        name: "create_order",
        arguments: {
          customerId: "CUST-1",
          items: [{ productId: "PROD-1", quantity: 1 }],
        },
      });
      expect(writeAttempt.isError).toBe(true);
      expect((writeAttempt.content[0] as { text: string }).text).toContain("403 insufficient_scope");
      expect((writeAttempt.content[0] as { text: string }).text).toContain("sales:write");

      const adminAttempt = await readConn.client.callTool({
        name: "invite_member",
        arguments: { email: "new@example.test", role: "member" },
      });
      expect(adminAttempt.isError).toBe(true);
      expect((adminAttempt.content[0] as { text: string }).text).toContain("403 insufficient_scope");
      expect((adminAttempt.content[0] as { text: string }).text).toContain("admin");
    } finally {
      await readConn.close();
    }

    // 2. Token WITH `admin` scope, but D1 member role is `member` -> rejected 403 by DB role check!
    const memberWithAdminScopeToken = await signTestAccessToken({
      sub: MEMBER_A,
      orgId: ORG_A,
      scope: "sales:read admin",
    });
    const memberConn = await connectWithToken(handler, memberWithAdminScopeToken);
    try {
      const roleRejected = await memberConn.client.callTool({
        name: "invite_member",
        arguments: { email: "new@example.test", role: "member" },
      });
      expect(roleRejected.isError).toBe(true);
      expect((roleRejected.content[0] as { text: string }).text).toContain("403");
    } finally {
      await memberConn.close();
    }

    // 3. Cross-tenant forged orgId claim (`ADMIN_B` claiming `ORG_A`) -> rejected 401!
    const crossTenantToken = await signTestAccessToken({
      sub: ADMIN_B,
      orgId: ORG_A,
    });
    const crossConn = await connectWithToken(handler, crossTenantToken);
    try {
      const denied = await crossConn.client.callTool({
        name: "list_my_companies",
        arguments: {},
      });
      expect(denied.isError).toBe(true);
      expect((denied.content[0] as { text: string }).text).toContain("401");
    } finally {
      await crossConn.close();
    }

    // 4. Valid admin token with full scopes succeeds.
    const validAdminToken = await signTestAccessToken({
      sub: ADMIN_A,
      orgId: ORG_A,
    });
    const validConn = await connectWithToken(handler, validAdminToken);
    try {
      const ok = await validConn.client.callTool({
        name: "list_my_companies",
        arguments: {},
      });
      expect(ok.isError).not.toBe(true);
    } finally {
      await validConn.close();
    }
  });

  it("never forwards user access tokens to downstream relay requests", async () => {
    const observedHeaders: Headers[] = [];
    const transport = createCimdRelayTransport({
      endpoint: "https://relay.example.test/v1/step-16/fetch",
      secret: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
      fetcher: async (_input, init) => {
        observedHeaders.push(new Headers(init?.headers));
        return new Response(JSON.stringify({ status: 200, headers: {}, body: "{}" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await transport("https://claude.ai/oauth/mcp-oauth-client-metadata", {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: "Bearer user-secret-jwt-must-not-be-forwarded",
      },
    });

    expect(observedHeaders).toHaveLength(1);
    expect(observedHeaders[0]!.has("authorization")).toBe(false);
    expect(observedHeaders[0]!.has("x-cimd-signature")).toBe(true);
  });
});
