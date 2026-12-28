import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../../src/auth";
import { createProtectedMcpHandler } from "../../src/index";
import type { SqlQueryExecutor } from "../../src/sales-queries";
import { OAUTH_SUPPORTED_SCOPES } from "../../src/security";
import { createServer } from "../../src/server";
import { signTestAccessToken } from "../auth-helpers";

export async function connectMcpTestClient(options: {
  userId: string;
  orgId: string;
  scopes?: readonly string[];
  queryExecutor?: SqlQueryExecutor;
  now?: () => number;
  headers?: Record<string, string>;
}) {
  const auth = createAuth(env);
  const issuer = getAuthBaseURL(env);
  const resource = getMcpResource(env);
  const mcpHandler = createMcpHandler(
    () => createServer(() => undefined, { queryExecutor: options.queryExecutor, now: options.now }),
    { route: "/mcp", legacy: "reject" },
  );
  const protectedHandler = createProtectedMcpHandler(auth, issuer, resource, (req, authInfo) =>
    mcpHandler.fetch(req, { authInfo }),
  );
  const token = await signTestAccessToken({
    sub: options.userId,
    orgId: options.orgId,
    scope: (options.scopes ?? OAUTH_SUPPORTED_SCOPES).join(" "),
  });

  const client = new Client(
    { name: "step18-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${issuer}/mcp`), {
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      req.headers.set("Authorization", `Bearer ${token}`);
      if (!req.headers.has("Host")) {
        req.headers.set("Host", new URL(resource).host);
      }
      if (options.headers) {
        for (const [key, value] of Object.entries(options.headers)) {
          req.headers.set(key, value);
        }
      }
      return protectedHandler(req);
    },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}
