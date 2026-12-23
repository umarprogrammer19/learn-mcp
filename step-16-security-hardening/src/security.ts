import {
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  requireScopes,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { resolveVerifiedTenantContext, type TenantContext } from "./tenant";
import { getUserStateStub } from "./user-state";

export const MCP_RESOURCE_SCOPES = [
  "sales:read",
  "sales:write",
  "reports:write",
  "events:read",
  "events:write",
  "admin",
] as const;

export const OAUTH_SUPPORTED_SCOPES = [
  "openid",
  "profile",
  "email",
  ...MCP_RESOURCE_SCOPES,
] as const;

/**
 * Least-privilege OAuth scope matrix for every registered MCP tool.
 * Every tool handler enforces its entry via `requireScopes` from
 * `@modelcontextprotocol/server` combined with live D1 membership/role checks.
 */
export const TOOL_SCOPES = {
  // Read-only sales, schema, company & status tools
  describe_schema: ["sales:read"],
  answer_business_question: ["sales:read"],
  compare_designs: ["sales:read"],
  list_orders: ["sales:read"],
  get_sales_summary: ["sales:read"],
  open_order_form: ["sales:read"],
  view_draft: ["sales:read"],
  get_company_settings: ["sales:read"],
  list_my_companies: ["sales:read"],
  list_company_members: ["sales:read"],
  search_sales_policy: ["sales:read"],
  find_products: ["sales:read"],
  get_import_status: ["sales:read"],
  get_report_status: ["sales:read"],

  // Order & draft mutation tools
  create_order: ["sales:write"],
  add_to_draft: ["sales:write"],
  clear_draft: ["sales:write"],
  submit_draft: ["sales:write"],

  // Report generation tools
  generate_sales_report: ["reports:write"],
  start_sales_report: ["reports:write"],

  // Events read & subscription tools
  list_recent_events: ["events:read"],
  list_event_subscriptions: ["events:read"],
  poll_events: ["events:read"],
  subscribe_to_events: ["events:write"],
  unsubscribe_from_events: ["events:write"],

  // Admin-only tools (enforced by both OAuth `admin` scope and D1 `role === "admin"`)
  invite_member: ["admin"],
  remove_member: ["admin"],
  update_company_settings: ["admin"],
  update_company_playbook: ["admin"],
  add_policy_document: ["admin"],
  bulk_import_orders: ["admin"],
  approve_report: ["admin"],
} as const satisfies Record<string, readonly [string, ...string[]]>;

export type RegisteredToolName = keyof typeof TOOL_SCOPES;

export const ADMIN_ONLY_TOOLS: ReadonlySet<RegisteredToolName> = new Set([
  "invite_member",
  "remove_member",
  "update_company_settings",
  "update_company_playbook",
  "add_policy_document",
  "bulk_import_orders",
  "approve_report",
]);

export type ToolAuthFailure = {
  ok: false;
  status: 401 | 403;
  message: string;
  tenant?: TenantContext;
  reason?: string;
};

export type ToolAuthSuccess = {
  ok: true;
  tenant: TenantContext;
};

export type ToolAuthResult = ToolAuthSuccess | ToolAuthFailure;

export async function enforceToolScopes(
  extra: ServerContext | undefined,
  requiredScopes: readonly [string, ...string[]],
): Promise<{ ok: true } | ToolAuthFailure> {
  const authInfo = extra?.http?.authInfo;
  if (!authInfo) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized (401): valid Bearer access token is required.",
    };
  }

  const challenge = await requireScopes(...requiredScopes)({
    request: {
      jsonrpc: "2.0",
      id: extra?.mcpReq?.id ?? 0,
      method: extra?.mcpReq?.method ?? "tools/call",
    },
    authInfo,
  });
  if (challenge) {
    return {
      ok: false,
      status: 403,
      message: `Forbidden (403 insufficient_scope): token lacks required scope(s): ${challenge.scopes.join(", ")}.`,
    };
  }

  return { ok: true };
}

/**
 * Enforces both layers of tool authorization:
 * 1. OAuth token scope check via SDK `requireScopes`
 * 2. Live D1 membership, active tenant status, and database role check
 */
export async function authorizeToolCall(
  env: Cloudflare.Env,
  extra: ServerContext | undefined,
  toolName: RegisteredToolName,
  options?: { requireAdmin?: boolean },
): Promise<ToolAuthResult> {
  const requiredScopes = TOOL_SCOPES[toolName];
  const scopeResult = await enforceToolScopes(extra, requiredScopes);
  if (!scopeResult.ok) {
    if (scopeResult.status === 403) {
      const tenant = await resolveVerifiedTenantContext(env, extra?.http?.authInfo).catch(() => null);
      return {
        ...scopeResult,
        reason: "insufficient_scope",
        ...(tenant ? { tenant } : {}),
      };
    }
    return scopeResult;
  }

  const tenant = await resolveVerifiedTenantContext(env, extra?.http?.authInfo);
  if (!tenant) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized (401): valid organization membership is required.",
    };
  }

  const needsAdmin = options?.requireAdmin ?? ADMIN_ONLY_TOOLS.has(toolName);
  if (needsAdmin && tenant.role !== "admin") {
    return {
      ok: false,
      status: 403,
      message: "Forbidden (403): only organization admins may perform this action.",
      tenant,
      reason: "insufficient_role",
    };
  }

  return { ok: true, tenant };
}

export interface SealedConfirmationPayload {
  jti: string;
  orgId: string;
  userId: string;
  toolName: RegisteredToolName;
  argsHash: string;
  issuedAt: number;
}

const ConfirmPhraseSchema = z.object({
  confirmText: z.string().min(1).max(128),
});

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalizeValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export async function canonicalArgsHash(args: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify(canonicalizeValue(args));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function getRequestStateSecret(env: Pick<Cloudflare.Env, "REQUEST_STATE_SECRET">): string {
  const secret = env.REQUEST_STATE_SECRET;
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error("REQUEST_STATE_SECRET must be configured with at least 32 bytes.");
  }
  return secret;
}

export function createConfirmationCodec(
  env: Pick<Cloudflare.Env, "REQUEST_STATE_SECRET">,
  ttlSeconds = 300,
): RequestStateCodec<SealedConfirmationPayload> {
  return createRequestStateCodec<SealedConfirmationPayload>({
    key: getRequestStateSecret(env),
    ttlSeconds,
    bind: (ctx) => {
      const orgId = String(ctx.http?.authInfo?.extra?.orgId ?? "");
      const userId = String(ctx.http?.authInfo?.extra?.sub ?? "");
      return `${orgId}\0${userId}\0${ctx.mcpReq.method}`;
    },
  });
}

export function clientSupportsFormElicitation(extra: ServerContext | undefined): boolean {
  const envelope = extra?.mcpReq?.envelope;
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return false;
  const caps = (envelope as Record<string, unknown>)[CLIENT_CAPABILITIES_META_KEY];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return false;
  const elicitation = (caps as Record<string, unknown>).elicitation;
  if (!elicitation || typeof elicitation !== "object" || Array.isArray(elicitation)) return false;
  const elicitObj = elicitation as Record<string, unknown>;
  // Per 2026-07-28, `elicitation: {}` or `elicitation: { form: ... }` supports form mode;
  // `{ url: {} }` without `form` only supports URL mode.
  if (Object.keys(elicitObj).length === 0) return true;
  return "form" in elicitObj && elicitObj.form !== false;
}

export type ConfirmationOutcome =
  | { status: "confirmed" }
  | { status: "prompt"; response: ReturnType<typeof inputRequired> | Record<string, unknown> }
  | { status: "cancelled"; response: Record<string, unknown> }
  | { status: "rejected"; message: string };

export async function requireActionConfirmation(options: {
  env: Cloudflare.Env;
  extra: ServerContext | undefined;
  tenant: TenantContext;
  toolName: RegisteredToolName;
  argsForHash: Record<string, unknown>;
  summary: string;
  expectedPhrase: string;
  confirmationToken?: string;
}): Promise<ConfirmationOutcome> {
  const { env, extra, tenant, toolName, argsForHash, summary, expectedPhrase, confirmationToken } =
    options;
  const codec = createConfirmationCodec(env);
  const argsHash = await canonicalArgsHash(argsForHash);
  const stub = getUserStateStub(env, tenant);

  if (clientSupportsFormElicitation(extra)) {
    const rawConfirm = extra?.mcpReq?.inputResponses?.confirm as
      | { action?: string }
      | undefined;
    if (rawConfirm?.action === "decline" || rawConfirm?.action === "cancel") {
      return {
        status: "cancelled",
        response: {
          content: [{ type: "text" as const, text: `Cancelled: ${summary}` }],
          structuredContent: { confirmed: false, cancelled: true, toolName },
        },
      };
    }

    const accepted = acceptedContent(extra?.mcpReq?.inputResponses, "confirm", ConfirmPhraseSchema);
    if (accepted) {
      const state = extra?.mcpReq?.requestState<SealedConfirmationPayload>();
      if (!state || typeof state !== "object") {
        return {
          status: "rejected",
          message: "Confirmation failed: missing sealed requestState.",
        };
      }
      if (
        state.orgId !== tenant.orgId ||
        state.userId !== tenant.userId ||
        state.toolName !== toolName ||
        state.argsHash !== argsHash
      ) {
        return {
          status: "rejected",
          message: "Confirmation failed: requestState does not match tool, arguments, or caller.",
        };
      }
      if (accepted.confirmText.trim().toUpperCase() !== expectedPhrase.trim().toUpperCase()) {
        return {
          status: "rejected",
          message: `Confirmation failed: expected "${expectedPhrase}".`,
        };
      }
      const fresh = await stub.consumeConfirmationNonce(state.jti);
      if (!fresh) {
        return {
          status: "rejected",
          message: "Confirmation failed: this confirmation has already been used.",
        };
      }
      return { status: "confirmed" };
    }

    if (!extra) {
      return {
        status: "rejected",
        message: "Confirmation failed: missing request context.",
      };
    }

    const sealed = await codec.mint(
      {
        jti: crypto.randomUUID(),
        orgId: tenant.orgId,
        userId: tenant.userId,
        toolName,
        argsHash,
        issuedAt: Date.now(),
      },
      extra,
    );

    return {
      status: "prompt",
      response: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${summary}\n\nType "${expectedPhrase}" to confirm.`,
            requestedSchema: ConfirmPhraseSchema,
          }),
        },
        requestState: sealed,
      }),
    };
  }

  // Two-call fallback for clients that do not advertise form-mode elicitation.
  if (confirmationToken) {
    if (!extra) {
      return {
        status: "rejected",
        message: "Confirmation failed: missing request context.",
      };
    }
    let state: SealedConfirmationPayload;
    try {
      state = await codec.verify(confirmationToken, extra);
    } catch {
      return {
        status: "rejected",
        message: "Confirmation failed: invalid, expired, or mismatched confirmationToken.",
      };
    }
    if (
      state.orgId !== tenant.orgId ||
      state.userId !== tenant.userId ||
      state.toolName !== toolName ||
      state.argsHash !== argsHash
    ) {
      return {
        status: "rejected",
        message: "Confirmation failed: confirmationToken does not match tool, arguments, or caller.",
      };
    }
    const fresh = await stub.consumeConfirmationNonce(state.jti);
    if (!fresh) {
      return {
        status: "rejected",
        message: "Confirmation failed: confirmationToken has already been used.",
      };
    }
    return { status: "confirmed" };
  }

  if (!extra) {
    return {
      status: "rejected",
      message: "Confirmation failed: missing request context.",
    };
  }

  const fallbackToken = await codec.mint(
    {
      jti: crypto.randomUUID(),
      orgId: tenant.orgId,
      userId: tenant.userId,
      toolName,
      argsHash,
      issuedAt: Date.now(),
    },
    extra,
  );
  const payload = {
    confirmationRequired: true,
    toolName,
    summary,
    confirmationToken: fallbackToken,
    instruction:
      "Re-call this tool with the exact same arguments plus confirmationToken to confirm.",
  };
  return {
    status: "prompt",
    response: {
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    },
  };
}

/**
 * Collects configured secret strings from Worker env so redaction can scrub
 * any accidental literal occurrences before logging or persisting metadata.
 */
export function collectKnownSecrets(env: Partial<Cloudflare.Env> | undefined): string[] {
  if (!env) return [];
  const raw: unknown[] = [
    env.BETTER_AUTH_SECRET,
    env.REQUEST_STATE_SECRET,
    env.CIMD_RELAY_HMAC_SECRET,
    env.RELAY_NONCE_STORE_SECRET,
    env.PASSWORD_KDF_HMAC_SECRET,
    env.SHARED_DATABASE_URL,
    env.ENTERPRISE_DATABASE_URL,
  ];
  return raw.filter((v): v is string => typeof v === "string" && v.length >= 12);
}

/**
 * Scrubs Bearer tokens, Postgres credentials, Authorization headers, webhook/API
 * secrets, and any provided literal secret values from log/error/audit text.
 */
export function redactSecrets(
  text: string,
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  let out = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(/(postgres(?:ql)?:\/\/)[^:@\s/]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/(authorization\s*[:=]\s*)([^\r\n,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:whsec|sk_live|sk_test|rk_live|rk_test)_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(
      /("?(?:access_token|refresh_token|confirmationToken|webhookSecret|client_secret|password|secret)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      "$1[REDACTED]",
    );

  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 12 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}
