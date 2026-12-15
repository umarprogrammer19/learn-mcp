import { createAuth, getAuthBaseURL, getMcpResource } from "./auth";
import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { handleSchemaMigration } from "./migrate";
import { renderOAuthConsentPage, renderOAuthLoginPage } from "./oauth-pages";
import { handleRelayNonceReservation, isRelayNoncePath } from "./relay-nonce";
import { createServer } from "./server";

// MCP server notifier proxy
let notifier: ServerNotifier | undefined;

export const notifierProxy = {
  resourcesChanged() {
    notifier?.resourcesChanged();
  },
  promptsChanged() {
    notifier?.promptsChanged();
  },
  toolsChanged() {
    notifier?.toolsChanged();
  },
  resourceUpdated(uri: string) {
    notifier?.resourceUpdated(uri);
  },
} satisfies ServerNotifier;

const createServerWithNotifier = () => {
  return createServer(() => notifierProxy);
};

const handler = createMcpHandler(createServerWithNotifier, {
  route: '/mcp',
  legacy: 'reject',
});

notifier = handler.notify;

export { handler };

type McpAuthInfo = NonNullable<
  NonNullable<Parameters<typeof handler.fetch>[1]>["authInfo"]
>;
type VerifiedClaims = Parameters<Parameters<typeof requireMcpAuth>[1]>[1];

function toMcpAuthInfo(request: Request, claims: VerifiedClaims): McpAuthInfo {
  const authorization = request.headers.get("Authorization");
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const clientId = claims.azp;
  const audience = claims.aud;
  const resource = typeof audience === "string" ? audience : audience?.[0];
  const expiresAt = claims.exp;
  const scope = claims.scope;

  if (!token || typeof clientId !== "string" || !resource || typeof expiresAt !== "number") {
    throw new Error("Verified MCP access token is missing required AuthInfo claims.");
  }

  return {
    token,
    clientId,
    scopes: typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [],
    expiresAt,
    resource: new URL(resource),
    extra: {
      sub: claims.sub,
      orgId: claims.orgId,
    },
  };
}

export function createProtectedMcpHandler(
  auth: ReturnType<typeof createAuth>,
  issuer: string,
  resource: string,
  dispatch: (request: Request, authInfo: McpAuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return requireMcpAuth(
    auth,
    (request, claims) => dispatch(request, toMcpAuthInfo(request, claims)),
    // The auth context base URL includes `/api/auth`; JWT `iss` is the configured origin.
    { issuer, resource },
  );
}

export default {
  fetch: (request, env, ctx) => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/schema-migration") {
      return handleSchemaMigration(request, env);
    }
    if (isRelayNoncePath(pathname)) {
      return handleRelayNonceReservation(request, env);
    }

    const auth = createAuth(env);
    const url = new URL(request.url);
    if (url.pathname === "/login") {
      return renderOAuthLoginPage(request, (env.ENVIRONMENT as string) === "development");
    }
    if (url.pathname === "/consent") {
      return renderOAuthConsentPage(request, env, auth);
    }
    if (url.pathname === "/mcp") {
      const wrapped = createProtectedMcpHandler(
        auth,
        getAuthBaseURL(env),
        getMcpResource(env),
        (req, authInfo) => handler.fetch(req, { authInfo }),
      );
      return wrapped(request);
    }
    return auth.handler(request);
  },
} satisfies ExportedHandler<Cloudflare.Env>;