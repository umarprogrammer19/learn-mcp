import { createAuth, getAuthBaseURL, getMcpResource } from "./auth";
import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { CompanyOperationError, acceptOrganizationInvitation } from "./company";
import {
  EVENTS_DLQ_NAME,
  EVENTS_QUEUE_NAME,
  handleEventsBatch,
  handleEventsDlqBatch,
} from "./events";
import {
  handleOrderImportsBatch,
  handleOrderImportsDlqBatch,
  ORDER_IMPORTS_DLQ_NAME,
  ORDER_IMPORTS_QUEUE_NAME,
} from "./imports";
import { handleSchemaMigration } from "./migrate";
import { renderOAuthConsentPage, renderOAuthLoginPage } from "./oauth-pages";
import { createTraceContext, emitStructuredLog, withSpan, type TraceContext } from "./observability";
import { handleRelayNonceReservation, isRelayNoncePath } from "./relay-nonce";
import { createServer } from "./server";
export { UserState } from "./user-state";
export { GenerateSalesReportWorkflow } from "./workflows/sales-report";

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

function toMcpAuthInfo(
  request: Request,
  claims: VerifiedClaims,
  expectedIssuer: string,
  expectedResource: string,
  requestTrace?: TraceContext,
): McpAuthInfo {
  const authorization = request.headers.get("Authorization");
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const clientId = claims.azp;
  const issuer = claims.iss;
  const audience = claims.aud;
  const audiences = Array.isArray(audience)
    ? audience
    : typeof audience === "string"
      ? [audience]
      : [];
  const expiresAt = claims.exp;
  const scope = claims.scope;

  if (
    !token ||
    typeof claims.sub !== "string" ||
    claims.sub.length === 0 ||
    typeof clientId !== "string" ||
    clientId.length === 0 ||
    issuer !== expectedIssuer ||
    !audiences.includes(expectedResource) ||
    typeof expiresAt !== "number" ||
    expiresAt * 1000 <= Date.now()
  ) {
    throw new Error("Verified MCP access token failed issuer, audience, or expiry validation.");
  }

  return {
    token,
    clientId,
    scopes: typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [],
    expiresAt,
    resource: new URL(expectedResource),
    extra: {
      sub: claims.sub,
      orgId: claims.orgId,
      ...(requestTrace ? { requestTrace } : {}),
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
    (request, claims) => {
      const cfRay = request.headers.get("cf-ray")?.trim() || undefined;
      const trace = createTraceContext({
        traceparent: request.headers.get("traceparent"),
        cfRay,
      });
      try {
        const authInfo = toMcpAuthInfo(request, claims, issuer, resource, trace);
        return dispatch(request, authInfo);
      } catch (error) {
        emitStructuredLog("warn", "mcp.auth.denied", {
          trace,
          outcome: "denied",
          error,
          attrs: { reason: "invalid_token" },
        });
        return Response.json(
          { error: "invalid_token", error_description: "Token failed validation." },
          { status: 401 },
        );
      }
    },
    // The auth context base URL includes `/api/auth`; JWT `iss` is the configured origin.
    { issuer, resource },
  );
}

async function handleAcceptInvitation(
  request: Request,
  env: Cloudflare.Env,
  auth: ReturnType<typeof createAuth>,
  url: URL,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed", message: "Use GET or POST to accept an invitation." },
      { status: 405 },
    );
  }

  let invitationId = url.searchParams.get("invitationId") ?? url.searchParams.get("id") ?? "";
  if (!invitationId && request.method === "POST") {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = (await request.json().catch(() => null)) as { invitationId?: unknown; id?: unknown } | null;
      if (typeof body?.invitationId === "string") invitationId = body.invitationId;
      else if (typeof body?.id === "string") invitationId = body.id;
    } else if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = await request.formData().catch(() => null);
      const raw = form?.get("invitationId") ?? form?.get("id");
      if (typeof raw === "string") invitationId = raw;
    }
  }

  if (!invitationId.trim()) {
    return Response.json(
      { error: "invalid_request", message: "invitationId is required." },
      { status: 400 },
    );
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id || !session.user.email) {
    return Response.json(
      {
        error: "unauthorized",
        message: "Sign in with the invited email account before accepting this invitation.",
      },
      { status: 401 },
    );
  }

  try {
    const accepted = await acceptOrganizationInvitation(
      env,
      {
        id: session.user.id,
        email: session.user.email,
        emailVerified: Boolean(session.user.emailVerified),
      },
      invitationId.trim(),
    );
    return Response.json({
      accepted: true,
      organizationId: accepted.organizationId,
      role: accepted.role,
    });
  } catch (error) {
    if (error instanceof CompanyOperationError) {
      const lower = error.message.toLowerCase();
      const status =
        lower.includes("not found") ? 404
          : lower.includes("does not match") || lower.includes("verified") ? 403
            : 400;
      return Response.json(
        { error: "invitation_error", message: error.message },
        { status },
      );
    }
    return Response.json(
      { error: "internal_error", message: "Failed to accept invitation." },
      { status: 500 },
    );
  }
}

// Build the Better Auth instance once per isolate instead of on every request.
// Constructing it (Kysely + D1 + the jwt/organization/mcp/cimd plugins) is the
// heaviest part of a request, and doing it per request pushed the Worker over
// the Free plan's per-invocation CPU limit, which the edge reported as error
// 1102 (HTTP 503) on every route. Bindings are constant for an isolate's
// lifetime, so one instance is safe here; this mirrors how `createMcpHandler`
// above is already built once at module level.
let cachedAuth: ReturnType<typeof createAuth> | undefined;

function getAuth(env: Cloudflare.Env): ReturnType<typeof createAuth> {
  return (cachedAuth ??= createAuth(env));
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

    const auth = getAuth(env);
    const url = new URL(request.url);
    if (url.pathname === "/login") {
      return renderOAuthLoginPage(request, (env.ENVIRONMENT as string) === "development");
    }
    if (url.pathname === "/consent") {
      return renderOAuthConsentPage(request, env, auth);
    }
    if (url.pathname === "/accept-invitation") {
      return handleAcceptInvitation(request, env, auth, url);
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
  queue: async (batch, env) => {
    const trace = createTraceContext();
    return withSpan(
      "queue.batch",
      trace,
      async () => {
        const orderImportsQueue = env.ORDER_IMPORTS_QUEUE_NAME || ORDER_IMPORTS_QUEUE_NAME;
        const orderImportsDlq = env.ORDER_IMPORTS_DLQ_NAME || ORDER_IMPORTS_DLQ_NAME;
        const eventsQueue = env.EVENTS_QUEUE_NAME || EVENTS_QUEUE_NAME;
        const eventsDlq = env.EVENTS_DLQ_NAME || EVENTS_DLQ_NAME;
        if (batch.queue === orderImportsDlq) {
          await handleOrderImportsDlqBatch(batch as MessageBatch<never>, env);
          return;
        }
        if (batch.queue === orderImportsQueue) {
          await handleOrderImportsBatch(batch as MessageBatch<never>, env);
          return;
        }
        if (batch.queue === eventsDlq) {
          await handleEventsDlqBatch(batch as MessageBatch<never>, env);
          return;
        }
        if (batch.queue === eventsQueue) {
          await handleEventsBatch(batch as MessageBatch<never>, env, { notifier: notifierProxy });
          return;
        }
        emitStructuredLog("error", "queue.unknown", {
          env,
          trace,
          outcome: "error",
          attrs: { queue: batch.queue },
        });
      },
      { env, attrs: { queue: batch.queue, batchSize: batch.messages.length } },
    );
  },
} satisfies ExportedHandler<Cloudflare.Env>;