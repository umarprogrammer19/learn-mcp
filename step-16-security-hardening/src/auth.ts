import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd, type CimdOptions } from "@better-auth/cimd";
import { createCimdRelayTransport } from "./cimd-client";
import { createPasswordKdfClient, type PasswordKdfClient } from "./password-kdf";
import { OAUTH_SUPPORTED_SCOPES } from "./security";

export interface AuthContext {
  auth: ReturnType<typeof betterAuth>;
}

export interface AuthConfigurationOptions {
  useSchemaTmp?: boolean;
  cimdRelayFetcher?: typeof fetch;
  passwordKdfFetcher?: typeof fetch;
}

export function getAuthBaseURL(env: Cloudflare.Env): string {
  return env.BETTER_AUTH_URL.startsWith("http")
    ? env.BETTER_AUTH_URL
    : `https://${env.BETTER_AUTH_URL}`;
}

export function getMcpResource(env: Cloudflare.Env): string {
  return `${getAuthBaseURL(env)}/mcp`;
}

export function createCimdTransport(
  env: Cloudflare.Env,
  fetcher?: typeof fetch,
): CimdOptions["fetchClientMetadataResource"] {
  let transport: CimdOptions["fetchClientMetadataResource"] | undefined;

  return async (input, init) => {
    if (!env.CIMD_RELAY_URL || !env.CIMD_RELAY_HMAC_SECRET) {
      throw new Error("Secure CIMD relay is not configured.");
    }
    transport ??= createCimdRelayTransport({
      endpoint: env.CIMD_RELAY_URL,
      secret: env.CIMD_RELAY_HMAC_SECRET,
      ...(fetcher ? { fetcher } : {}),
    });
    return transport(input, init);
  };
}

/**
 * Creates a Better Auth instance bound to the given Worker environment.
 *
 * The base URL is fixed via BETTER_AUTH_URL (not derived from the request Host
 * header, which would be a DNS-rebinding vector). The D1 binding is passed
 * directly; Better Auth's kysely adapter auto-detects D1 by its `batch`/`exec`/
 * `prepare` methods and uses D1SqliteDialect with transactions disabled.
 */
export function createAuth(env: Cloudflare.Env, options?: AuthConfigurationOptions) {
  const baseURL = getAuthBaseURL(env);
  const db = options?.useSchemaTmp ? env.DB_SCHEMA_TMP : env.DB;
  let kdfClient: PasswordKdfClient | undefined;
  const getKdfClient = (): PasswordKdfClient => {
    if (!env.PASSWORD_KDF_URL || !env.PASSWORD_KDF_HMAC_SECRET) {
      throw new Error("Password KDF service is not configured.");
    }
    kdfClient ??= createPasswordKdfClient({
      baseUrl: env.PASSWORD_KDF_URL,
      secret: env.PASSWORD_KDF_HMAC_SECRET,
      ...(options?.passwordKdfFetcher ? { fetcher: options.passwordKdfFetcher } : {}),
    });
    return kdfClient;
  };

  return betterAuth({
    database: db,
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [baseURL],
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": {
          window: 60,
          max: 10,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: (env.ENVIRONMENT as string) !== "development",
      password: {
        hash: (password) => getKdfClient().hash(password),
        verify: (data) => getKdfClient().verify(data),
      },
    },
// disabledPaths: ["/token"], // Not in type definition
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          expirationTime: "15m",
          issuer: baseURL,
          audience: getMcpResource(env),
          definePayload: async ({ user, session }) => {
            // Organization claim is added at the OAuth token level via
            // customAccessTokenClaims (see mcp plugin options below). Here we
            // only ensure the subject is the user id.
            return { sub: user.id };
          },
        },
      }),
      organization({
        creatorRole: "admin",
        // Roles are restricted to admin/member only; "owner" is never assigned
        // by our provisioning code (see tenant.ts). allowUserToCreateOrganization
        // is true so the first sign-in can create a personal org.
        allowUserToCreateOrganization: true,
      }),
      mcp({
        resource: getMcpResource(env),
        scopes: [...OAUTH_SUPPORTED_SCOPES],
        loginPage: "/login",
        consentPage: "/consent",
        customAccessTokenClaims: async ({ user }) => {
          // Resolve current membership from D1 to attach the org claim.
          // If the user has no organization, attach none; the resource server
          // re-checks membership on every call.
          if (!user) return {};
          // Lazy import to avoid circular dependency with tenant.ts
          const { resolveActiveMembership } = await import("./tenant");
          const membership = await resolveActiveMembership(env, user.id);
          if (!membership) return {};
          return { orgId: membership.organizationId };
        },
  // disabledPaths: ["/token"], // Not in type definition
      }),
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: createCimdTransport(
          env,
          options?.cimdRelayFetcher,
        ),
        isMetadataDocumentUrlAllowed: (clientIdUrl) => {
          const host = new URL(clientIdUrl).hostname;
          return host === "claude.ai" || host === "chatgpt.com";
        },
      }),
    ],
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            // Ensure the active organization is set on the session when the
            // user has a personal org. Idempotent: only sets if missing.
            try {
              const { ensurePersonalOrganization } = await import("./tenant");
              const orgId = await ensurePersonalOrganization(env, session.userId);
              if (orgId && !session.activeOrganizationId) {
                return { data: { ...session, activeOrganizationId: orgId } };
              }
            } catch {
              // Partial failure: do not block session creation; retry on next call.
            }
            return { data: session };
          },
        },
      },
    },
  });
}