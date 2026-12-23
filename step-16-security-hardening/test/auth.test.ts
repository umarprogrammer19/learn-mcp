import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth, createCimdTransport, getAuthBaseURL, getMcpResource } from "../src/auth";
import { createProtectedMcpHandler } from "../src/index";
import { handleSchemaMigration } from "../src/migrate";
import { signTestAccessToken } from "./auth-helpers";
import { resolveVerifiedTenantContext } from "../src/tenant";
import { MCP_RESOURCE_SCOPES, OAUTH_SUPPORTED_SCOPES } from "../src/security";

const ORIGIN = "http://localhost";

function workerRequest(path: string, token?: string): Request {
  return new Request(new URL(path, ORIGIN), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Host": "localhost",
      "MCP-Protocol-Version": "2026-07-28",
      "Accept": "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
}

function localMigrationEnv(secret?: string): Cloudflare.Env {
  const localEnv = Object.create(env) as Cloudflare.Env;
  Object.defineProperties(localEnv, {
    ENVIRONMENT: { value: "development" },
    MIGRATION_SECRET: { value: secret },
  });
  return localEnv;
}

describe("HTTP auth middleware", () => {
  it("returns 401 for a missing bearer token on /mcp", async () => {
    const response = await exports.default!.fetch(workerRequest("/mcp"));
    expect(response.status).toBe(401);
  });

  it("returns 401 for an invalid bearer token on /mcp", async () => {
    const response = await exports.default!.fetch(
      workerRequest("/mcp", "not.a.valid.jwt"),
    );
    expect(response.status).toBe(401);
  });

  it("rejects the local migration endpoint without its bearer secret", async () => {
    const response = await handleSchemaMigration(
      new Request(`${ORIGIN}/schema-migration`, { method: "POST" }),
      localMigrationEnv(),
    );
    expect(response.status).toBe(403);
  });

  it("fails closed for missing or malformed tenant claims", async () => {
    expect(await resolveVerifiedTenantContext(env, undefined)).toBeNull();
    expect(await resolveVerifiedTenantContext(env, { extra: {} })).toBeNull();
    expect(await resolveVerifiedTenantContext(env, { extra: { sub: 42, orgId: "org" } })).toBeNull();
    expect(await resolveVerifiedTenantContext(env, { extra: { sub: "", orgId: "org" } })).toBeNull();
  });

  it("accepts a valid signed JWT bound to the configured MCP resource", async () => {
    const token = await signTestAccessToken({
      sub: "valid-user",
      orgId: "valid-org",
    });
    const auth = createAuth(env);
    const verified = await auth.api.verifyJWT({ body: { token } });
    expect(verified.payload).toMatchObject({
      sub: "valid-user",
      orgId: "valid-org",
      azp: "step-07-test-client",
      aud: getMcpResource(env),
    });
    const protectedHandler = createProtectedMcpHandler(
      auth,
      getAuthBaseURL(env),
      getMcpResource(env),
      async () => new Response("accepted"),
    );
    const response = await protectedHandler(workerRequest("/mcp", token));
    expect(response.status, response.headers.get("WWW-Authenticate") ?? "").toBe(200);
  });

  it("rejects expired JWTs and tokens bound to another audience or MCP resource", async () => {
    const auth = createAuth(env);
    const payload = {
      sub: "negative-token-user",
      orgId: "negative-token-org",
      azp: "step-07-test-client",
      scope: "notes:read notes:write",
    };
    const expired = await auth.api.signJWT({
      body: { payload: { ...payload, aud: getMcpResource(env), exp: 1 } },
    });
    const wrongAudience = await auth.api.signJWT({
      body: { payload: { ...payload, aud: "https://example.test/other-resource" } },
    });

    for (const token of [expired.token, wrongAudience.token]) {
      const response = await exports.default!.fetch(workerRequest("/mcp", token));
      expect(response.status).toBe(401);
    }

    const valid = await signTestAccessToken({
      sub: payload.sub,
      orgId: payload.orgId,
    });
    const wrongResourceHandler = createProtectedMcpHandler(
      auth,
      getAuthBaseURL(env),
      "https://example.test/other-resource",
      async () => new Response("should not be called"),
    );
    expect((await wrongResourceHandler(workerRequest("/mcp", valid))).status).toBe(401);
  });

  it("verifies production JWTs with DB and never accesses DB_SCHEMA_TMP", async () => {
    const token = await signTestAccessToken({
      sub: "production-user",
      orgId: "production-org",
    });
    const productionEnv = Object.create(env) as Cloudflare.Env;
    let normalDatabaseRead = false;
    let temporaryDatabaseRead = false;
    Object.defineProperties(productionEnv, {
      ENVIRONMENT: { value: "production" },
      DB: {
        get: () => {
          normalDatabaseRead = true;
          return env.DB;
        },
      },
      DB_SCHEMA_TMP: {
        get: () => {
          temporaryDatabaseRead = true;
          throw new Error("Production authentication must not use DB_SCHEMA_TMP.");
        },
      },
    });

    const verified = await createAuth(productionEnv).api.verifyJWT({ body: { token } });
    expect(verified.payload).toMatchObject({
      sub: "production-user",
      orgId: "production-org",
    });
    expect(normalDatabaseRead).toBe(true);
    expect(temporaryDatabaseRead).toBe(false);
  });

  it("forwards verified AuthInfo claims without leaking them between requests", async () => {
    const auth = createAuth(env);
    const received: Array<{
      clientId: string;
      scopes: string[];
      resource: string | undefined;
      sub: unknown;
      orgId: unknown;
    }> = [];
    const protectedHandler = createProtectedMcpHandler(
      auth,
      getAuthBaseURL(env),
      getMcpResource(env),
      async (_request, authInfo) => {
        received.push({
          clientId: authInfo.clientId,
          scopes: authInfo.scopes,
          resource: authInfo.resource?.toString(),
          sub: authInfo.extra?.sub,
          orgId: authInfo.extra?.orgId,
        });
        return new Response("ok");
      },
    );

    const identities = [
      { sub: "first-user", orgId: "first-org" },
      { sub: "second-user", orgId: "second-org" },
    ];
    for (const identity of identities) {
      const token = await signTestAccessToken(identity);
      const response = await protectedHandler(workerRequest("/mcp", token));
      expect(response.status, response.headers.get("WWW-Authenticate") ?? "").toBe(200);
    }

    expect(received).toEqual([
      {
        clientId: "step-07-test-client",
        scopes: [...OAUTH_SUPPORTED_SCOPES],
        resource: getMcpResource(env),
        sub: "first-user",
        orgId: "first-org",
      },
      {
        clientId: "step-07-test-client",
        scopes: [...OAUTH_SUPPORTED_SCOPES],
        resource: getMcpResource(env),
        sub: "second-user",
        orgId: "second-org",
      },
    ]);
  });
});

describe("OAuth discovery and registration", () => {
  it("publishes authorization and token endpoints for the configured issuer", async () => {
    const response = await exports.default!.fetch(
      new Request(`${getAuthBaseURL(env)}/.well-known/oauth-authorization-server`),
    );
    const metadata = await response.json<{
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      code_challenge_methods_supported: string[];
      client_id_metadata_document_supported?: boolean;
    }>();

    expect(response.status).toBe(200);
    expect(metadata).toMatchObject({
      issuer: getAuthBaseURL(env),
      authorization_endpoint: `${getAuthBaseURL(env)}/api/auth/oauth2/authorize`,
      token_endpoint: `${getAuthBaseURL(env)}/api/auth/oauth2/token`,
      code_challenge_methods_supported: ["S256"],
    });
    expect(metadata.client_id_metadata_document_supported).toBe(true);
  });

  it("routes Claude CIMD discovery through the signed relay callback", async () => {
    const relayEndpoint = "http://127.0.0.1:8788/v1/fetch";
    const localEnv = Object.create(env) as Cloudflare.Env;
    Object.defineProperties(localEnv, {
      CIMD_RELAY_URL: { value: relayEndpoint },
      CIMD_RELAY_HMAC_SECRET: { value: "A".repeat(43) },
    });
    const relayRequests: Request[] = [];
    const auth = createAuth(localEnv, {
      cimdRelayFetcher: async (input, init) => {
        relayRequests.push(new Request(input, init));
        return new Response("relay unavailable", { status: 502 });
      },
    });

    await auth.handler(new Request(
      `${getAuthBaseURL(localEnv)}/api/auth/oauth2/authorize?` + new URLSearchParams({
        response_type: "code",
        client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        scope: "openid",
        state: "test-state",
        code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
        code_challenge_method: "S256",
        resource: getMcpResource(localEnv),
      }),
    ));

    expect(relayRequests).toHaveLength(1);
    expect(relayRequests[0]?.url).toBe(relayEndpoint);
    expect(relayRequests[0]?.headers.get("x-cimd-signature")).toMatch(/^[a-f0-9]{64}$/);
    expect(await relayRequests[0]?.json()).toMatchObject({
      url: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      method: "GET",
    });
  });

  it("routes ChatGPT CIMD discovery through the signed relay callback", async () => {
    const relayEndpoint = "http://127.0.0.1:8788/v1/fetch";
    const localEnv = Object.create(env) as Cloudflare.Env;
    Object.defineProperties(localEnv, {
      CIMD_RELAY_URL: { value: relayEndpoint },
      CIMD_RELAY_HMAC_SECRET: { value: "B".repeat(43) },
    });
    const relayRequests: Request[] = [];
    const auth = createAuth(localEnv, {
      cimdRelayFetcher: async (input, init) => {
        relayRequests.push(new Request(input, init));
        return new Response("relay unavailable", { status: 502 });
      },
    });

    await auth.handler(new Request(
      `${getAuthBaseURL(localEnv)}/api/auth/oauth2/authorize?` + new URLSearchParams({
        response_type: "code",
        client_id: "https://chatgpt.com/oauth/client.json",
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        scope: "openid",
        state: "test-state",
        code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
        code_challenge_method: "S256",
        resource: getMcpResource(localEnv),
      }),
    ));

    expect(relayRequests).toHaveLength(1);
    expect(relayRequests[0]?.url).toBe(relayEndpoint);
    expect(await relayRequests[0]?.json()).toMatchObject({
      url: "https://chatgpt.com/oauth/client.json",
      method: "GET",
    });
  });

  it("routes ChatGPT JWKS resources through the same relay adapter", async () => {
    const relayEndpoint = "http://127.0.0.1:8788/v1/fetch";
    const localEnv = Object.create(env) as Cloudflare.Env;
    Object.defineProperties(localEnv, {
      CIMD_RELAY_URL: { value: relayEndpoint },
      CIMD_RELAY_HMAC_SECRET: { value: "C".repeat(43) },
    });
    let relayRequest: Request | undefined;
    const transport = createCimdTransport(localEnv, async (input, init) => {
      relayRequest = new Request(input, init);
      return Response.json({ keys: [] });
    });

    const response = await transport("https://chatgpt.com/oauth/jwks.json", {
      headers: { accept: "application/json" },
      redirect: "manual",
    });

    expect(response.status).toBe(200);
    expect(relayRequest?.url).toBe(relayEndpoint);
    expect(await relayRequest?.json()).toMatchObject({
      url: "https://chatgpt.com/oauth/jwks.json",
      method: "GET",
    });
  });

  it("fails closed when the relay rejects authentication or is unavailable", async () => {
    const relayEndpoint = "http://127.0.0.1:8788/v1/fetch";
    const localEnv = Object.create(env) as Cloudflare.Env;
    Object.defineProperties(localEnv, {
      CIMD_RELAY_URL: { value: relayEndpoint },
      CIMD_RELAY_HMAC_SECRET: { value: "D".repeat(43) },
    });
    const relayRequests: Request[] = [];
    const transport = createCimdTransport(localEnv, async (input, init) => {
      relayRequests.push(new Request(input, init));
      return new Response("Unauthorized", { status: 401 });
    });

    const response = await transport("https://chatgpt.com/oauth/client.json");
    expect(response.status).toBe(401);
    expect(relayRequests).toHaveLength(1);
    expect(relayRequests[0]?.url).toBe(relayEndpoint);

    const unavailable = createCimdTransport(localEnv, async () => {
      throw new Error("relay connection refused");
    });
    await expect(unavailable("https://chatgpt.com/oauth/client.json")).rejects.toThrow(
      "relay connection refused",
    );

    const authRelayRequests: Request[] = [];
    const auth = createAuth(localEnv, {
      cimdRelayFetcher: async (input, init) => {
        authRelayRequests.push(new Request(input, init));
        return new Response("Unauthorized", { status: 401 });
      },
    });
    const authorizationResponse = await auth.handler(new Request(
      `${getAuthBaseURL(localEnv)}/api/auth/oauth2/authorize?` + new URLSearchParams({
        response_type: "code",
        client_id: "https://chatgpt.com/oauth/client.json",
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        scope: "openid",
        state: "relay-auth-failure",
        code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
        code_challenge_method: "S256",
        resource: getMcpResource(localEnv),
      }),
    ));
    expect(authorizationResponse.status).toBeGreaterThanOrEqual(400);
    expect(authRelayRequests).toHaveLength(1);
  });

  it("rejects CIMD retrieval when the secure relay is not configured", async () => {
    const unconfiguredEnv = Object.create(env) as Cloudflare.Env;
    Object.defineProperties(unconfiguredEnv, {
      CIMD_RELAY_URL: { value: "" },
      CIMD_RELAY_HMAC_SECRET: { value: "" },
    });
    const transport = createCimdTransport(unconfiguredEnv);
    await expect(
      transport("https://chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("Secure CIMD relay is not configured");
  });

  it("publishes protected-resource metadata for the configured MCP origin", async () => {
    const response = await exports.default!.fetch(
      new Request(`${getAuthBaseURL(env)}/.well-known/oauth-protected-resource/mcp`),
    );
    const metadata = await response.json<{
      resource: string;
      authorization_servers: string[];
    }>();

    expect(response.status).toBe(200);
    expect(metadata).toEqual({
      resource: getMcpResource(env),
      authorization_servers: [getAuthBaseURL(env)],
      bearer_methods_supported: ["header"],
      dpop_signing_alg_values_supported: expect.any(Array),
      scopes_supported: [...MCP_RESOURCE_SCOPES],
    });
  });

  it("keeps dynamic OAuth client registration disabled", async () => {
    const response = await exports.default!.fetch(
      new Request(`${getAuthBaseURL(env)}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Unregistered test client",
          redirect_uris: ["http://localhost/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    const result = await response.json<{ error: string; error_description: string }>();

    expect(response.status).toBe(403);
    expect(result).toMatchObject({
      error: "access_denied",
      error_description: "Client registration is disabled",
    });
  });

});

describe("migration DB separation", () => {
  it("blocks migration outside local development before accessing either database", async () => {
    const productionEnv = Object.create(env) as Cloudflare.Env;
    let databaseAccessed = false;
    Object.defineProperties(productionEnv, {
      ENVIRONMENT: { value: "production" },
      MIGRATION_SECRET: { value: "test-secret" },
      DB: {
        get: () => {
          databaseAccessed = true;
          throw new Error("DB accessed");
        },
      },
      DB_SCHEMA_TMP: {
        get: () => {
          databaseAccessed = true;
          throw new Error("DB_SCHEMA_TMP accessed");
        },
      },
    });

    const response = await handleSchemaMigration(
      new Request(`${ORIGIN}/schema-migration`, {
        method: "POST",
        headers: { Authorization: "Bearer test-secret" },
      }),
      productionEnv,
    );

    expect(response.status).toBe(403);
    expect(databaseAccessed).toBe(false);
  });

  it("runs local schema migrations against DB_SCHEMA_TMP and never reads DB", async () => {
    const localEnv = localMigrationEnv("test-migration-secret");
    let normalDatabaseRead = false;
    let temporaryDatabaseRead = false;
    Object.defineProperties(localEnv, {
      DB: {
        get: () => {
          normalDatabaseRead = true;
          throw new Error("Normal authentication database must not be used by migrations.");
        },
      },
      DB_SCHEMA_TMP: {
        get: () => {
          temporaryDatabaseRead = true;
          return env.DB_SCHEMA_TMP;
        },
      },
    });

    const response = await handleSchemaMigration(
      new Request(`${ORIGIN}/schema-migration`, {
        method: "POST",
        headers: { Authorization: "Bearer test-migration-secret" },
      }),
      localEnv,
    );

    expect(response.status).toBe(200);
    expect(temporaryDatabaseRead).toBe(true);
    expect(normalDatabaseRead).toBe(false);
  });

  it("initializes every configured auth table and required index in both D1 bindings", async () => {
    const requiredIndexes = [
      "session_userId_idx",
      "session_token_uidx",
      "user_email_uidx",
      "account_userId_idx",
      "verification_identifier_idx",
      "organization_slug_uidx",
      "member_organizationId_idx",
      "member_userId_idx",
      "invitation_organizationId_idx",
      "invitation_email_idx",
      "oauthClient_userId_idx",
      "oauthClient_clientId_uidx",
      "oauthResource_identifier_uidx",
      "oauthClientResource_clientId_idx",
      "oauthClientResource_resourceId_idx",
      "oauthRefreshToken_clientId_idx",
      "oauthRefreshToken_sessionId_idx",
      "oauthRefreshToken_userId_idx",
      "oauthRefreshToken_authorizationCodeId_idx",
      "oauthRefreshToken_token_uidx",
      "oauthAccessToken_clientId_idx",
      "oauthAccessToken_sessionId_idx",
      "oauthAccessToken_userId_idx",
      "oauthAccessToken_authorizationCodeId_idx",
      "oauthAccessToken_refreshId_idx",
      "oauthAccessToken_token_uidx",
      "oauthConsent_clientId_idx",
      "oauthConsent_userId_idx",
      "oauthClientResource_clientId_resourceId_uidx",
    ];
    const configuredTables = Object.keys((await createAuth(env).$context).tables);

    for (const database of [env.DB, env.DB_SCHEMA_TMP]) {
      const tables = await database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all<{ name: string }>();
      const indexes = await database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all<{ name: string }>();

      expect(tables.results.map(({ name }) => name)).toEqual(
        expect.arrayContaining(configuredTables),
      );
      expect(indexes.results.map(({ name }) => name)).toEqual(
        expect.arrayContaining(requiredIndexes),
      );
    }
  });

  it("rejects duplicate values for all seven unique indexes in both databases", async () => {
    const createdAt = new Date().toISOString();

    for (const database of [env.DB, env.DB_SCHEMA_TMP]) {
      const suffix = crypto.randomUUID();
      const userId = `unique-user-${suffix}`;
      const clientId = `unique-client-${suffix}`;
      await database
        .prepare(
          'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(userId, "Unique Test", `unique-${suffix}@example.test`, 0, createdAt, createdAt)
        .run();
      await database
        .prepare(
          'INSERT INTO "oauthClient" (id, clientId, redirectUris) VALUES (?, ?, ?)',
        )
        .bind(`client-${suffix}`, clientId, "[]")
        .run();

      const uniqueInsertions = [
        {
          sql: 'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
          original: [`user-original-${suffix}`, "User", `shared-${suffix}@example.test`, 0, createdAt, createdAt],
          duplicate: [`user-duplicate-${suffix}`, "User", `shared-${suffix}@example.test`, 0, createdAt, createdAt],
        },
        {
          sql: 'INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)',
          original: [`session-original-${suffix}`, createdAt, `shared-session-${suffix}`, createdAt, createdAt, userId],
          duplicate: [`session-duplicate-${suffix}`, createdAt, `shared-session-${suffix}`, createdAt, createdAt, userId],
        },
        {
          sql: 'INSERT INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)',
          original: [`org-original-${suffix}`, "Organization", `shared-org-${suffix}`, createdAt],
          duplicate: [`org-duplicate-${suffix}`, "Organization", `shared-org-${suffix}`, createdAt],
        },
        {
          sql: 'INSERT INTO "oauthClient" (id, clientId, redirectUris) VALUES (?, ?, ?)',
          original: [`oauth-client-original-${suffix}`, `shared-client-${suffix}`, "[]"],
          duplicate: [`oauth-client-duplicate-${suffix}`, `shared-client-${suffix}`, "[]"],
        },
        {
          sql: 'INSERT INTO "oauthResource" (id, identifier, name) VALUES (?, ?, ?)',
          original: [`resource-original-${suffix}`, `shared-resource-${suffix}`, "Resource"],
          duplicate: [`resource-duplicate-${suffix}`, `shared-resource-${suffix}`, "Resource"],
        },
        {
          sql: 'INSERT INTO "oauthRefreshToken" (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)',
          original: [`refresh-original-${suffix}`, `shared-refresh-${suffix}`, clientId, userId, createdAt, createdAt, "[]"],
          duplicate: [`refresh-duplicate-${suffix}`, `shared-refresh-${suffix}`, clientId, userId, createdAt, createdAt, "[]"],
        },
        {
          sql: 'INSERT INTO "oauthAccessToken" (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)',
          original: [`access-original-${suffix}`, `shared-access-${suffix}`, clientId, userId, createdAt, createdAt, "[]"],
          duplicate: [`access-duplicate-${suffix}`, `shared-access-${suffix}`, clientId, userId, createdAt, createdAt, "[]"],
        },
      ];

      for (const { sql, original, duplicate } of uniqueInsertions) {
        await database.prepare(sql).bind(...original).run();
        await expect(database.prepare(sql).bind(...duplicate).run()).rejects.toThrow();
      }
    }
  });
});
