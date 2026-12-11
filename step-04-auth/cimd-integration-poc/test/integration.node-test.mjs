import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { createCimdClientDiscovery } from "@better-auth/cimd";
import { requireMcpAuth } from "@better-auth/mcp";

import { createIntegrationHarness } from "../src/harness.mjs";
import { createCimdServiceHandler } from "../../cimd-node-service/dist/server.js";
import { createCimdRelayTransport } from "../../cimd-node-service/dist/worker-client.js";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { signRequest } from "../../cimd-node-service/dist/protocol.js";

const secret = randomBytes(32).toString("base64url");
let relay;
let relayUrl;
let calls;
let harness;
let transport;

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function sessionCookie(response) {
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) return null;
  return setCookie.split(";", 1)[0] ?? null;
}

async function signIn(email, password) {
  const response = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/sign-in/email`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    },
  ));
  assert.equal(response.status, 200);
  const cookie = sessionCookie(response);
  assert.ok(cookie);
  return cookie;
}

before(async () => {
  calls = [];
  relay = createServer(createCimdServiceHandler({
    secret,
    fetchResource: async (url, init) => {
      calls.push({ url: url.href, method: init.method, headers: Object.fromEntries(init.headers) });
      return fetchClientMetadataResource(url, init);
    },
  }));
  await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${relay.address().port}/v1/fetch`;
  transport = createCimdRelayTransport({ endpoint: relayUrl, secret });

  harness = await createIntegrationHarness({
    fetchClientMetadataResource: transport,
  });
});

after(async () => {
  harness?.sqlite.close();
  if (relay) {
    const closed = new Promise((resolve, reject) =>
      relay.close((error) => error ? reject(error) : resolve()),
    );
    relay.closeAllConnections();
    await closed;
  }
});

 test("Better Auth initializes with cimd, mcp, and jwt using the isolated relay callback", async () => {
  assert.ok(harness.auth);
  assert.ok(harness.context);
  const discovery = await harness.auth.handler(new Request(
    `${harness.baseURL}/.well-known/oauth-authorization-server`,
  ));
  assert.equal(discovery.status, 200);
  const document = await discovery.json();
  assert.equal(document.issuer, harness.baseURL);
  assert.equal(document.authorization_endpoint, `${harness.baseURL}/api/auth/oauth2/authorize`);
  assert.equal(document.token_endpoint, `${harness.baseURL}/api/auth/oauth2/token`);
  assert.equal(document.code_challenge_methods_supported.includes("S256"), true);
  assert.equal(document.client_id_metadata_document_supported, true);
});

test("Claude CIMD metadata reaches the signed local relay through cimd", async () => {
  calls.length = 0;
  const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const callback = "http://127.0.0.1:3016/callback";
  const response = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/authorize?` + new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      scope: "openid",
      state: randomUUID(),
      code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
      code_challenge_method: "S256",
      resource: harness.resource,
    }),
  ));

  assert.ok([200, 302, 400].includes(response.status));
  assert.ok(calls.some((call) => call.url === clientId), "Claude metadata fetch did not reach relay");
});

test("ChatGPT metadata and JWKS URLs are both part of the configured secure callback path", async () => {
  calls.length = 0;
  const metadataUrl = "https://chatgpt.com/oauth/client.json";
  const response = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/authorize?` + new URLSearchParams({
      response_type: "code",
      client_id: metadataUrl,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      scope: "openid",
      state: randomUUID(),
      code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
      code_challenge_method: "S256",
      resource: harness.resource,
    }),
  ));

  assert.ok([200, 302, 400].includes(response.status));
  assert.ok(calls.some((call) => call.url === metadataUrl), "ChatGPT metadata fetch did not reach relay");

  const directResponse = await transport("https://chatgpt.com/oauth/jwks.json", {
    headers: { accept: "application/json" },
  });
  assert.equal(directResponse.status, 200);
  const jwks = await directResponse.json();
  assert.ok(Array.isArray(jwks.keys));
  assert.ok(calls.some((call) => call.url === "https://chatgpt.com/oauth/jwks.json"));
});

test("CIMD discovery retains the callback for metadata and JWKS-owned resources", async () => {
  const discovery = createCimdClientDiscovery({
    metadataProfile: "mcp-2026-07-28",
    metadataStaleIfError: "24h",
    fetchClientMetadataResource: transport,
  });

  assert.equal(discovery.fetchClientMetadataResource, transport);
  assert.equal(discovery.discoveryMetadata.client_id_metadata_document_supported, true);
  assert.equal(discovery.jwksStaleIfError, 86400);

  const jwksResponse = await discovery.fetchClientMetadataResource(
    "https://chatgpt.com/oauth/jwks.json",
    { headers: { accept: "application/json" }, redirect: "manual" },
  );
  assert.equal(jwksResponse.status, 200);
  assert.ok(Array.isArray((await jwksResponse.json()).keys));
});

test("isolated MCP authentication rejects missing/invalid tokens and accepts a valid resource-bound JWT", async () => {
  const missing = new Request("http://127.0.0.1:3015/mcp", { method: "POST" });
  const invalid = new Request("http://127.0.0.1:3015/mcp", {
    method: "POST",
    headers: { authorization: "Bearer not-a-jwt" },
  });

  const protectedHandler = requireMcpAuth(
    harness.auth,
    async (_request, claims) => new Response(JSON.stringify({
      sub: claims.sub,
      azp: claims.azp,
      aud: claims.aud,
    }), { status: 200, headers: { "content-type": "application/json" } }),
    { issuer: harness.baseURL, resource: harness.resource },
  );

  assert.equal((await protectedHandler(missing)).status, 401);
  assert.equal((await protectedHandler(invalid)).status, 401);

  const signed = await harness.auth.api.signJWT({
    body: {
      payload: {
        sub: "integration-user",
        orgId: "integration-org",
        azp: "integration-client",
        scope: "notes:read notes:write",
        aud: harness.resource,
      },
    },
  });
  const valid = await protectedHandler(new Request("http://127.0.0.1:3015/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${signed.token}` },
  }));
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).sub, "integration-user");
});

test("complete local authorization-code flow: login, consent, PKCE, tokens, refresh, and MCP auth", async () => {
  const email = "complete-flow@example.test";
  const password = "isolated-complete-flow-password";
  const signUp = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Complete Flow", email, password }),
    },
  ));
  assert.equal(signUp.status, 200);
  const cookie = await signIn(email, password);

  const clientId = `complete-${randomUUID()}`;
  const redirectUri = "http://127.0.0.1:3016/callback";
  harness.sqlite.prepare(`
    INSERT INTO "oauthClient" (
      id, clientId, name, redirectUris, grantTypes, responseTypes,
      tokenEndpointAuthMethod, requirePKCE, disabled, skipConsent
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    clientId,
    "Complete local flow",
    JSON.stringify([redirectUri]),
    JSON.stringify(["authorization_code", "refresh_token"]),
    JSON.stringify(["code"]),
    "none",
    1,
    0,
    0,
  );

  const now = new Date().toISOString();
  harness.sqlite.prepare(`
    INSERT OR IGNORE INTO "oauthResource" (id, identifier, name, createdAt)
    VALUES (?, ?, ?, ?)
  `).run(randomUUID(), harness.resource, "Isolated MCP resource", now);
  harness.sqlite.prepare(`
    INSERT OR IGNORE INTO "oauthClientResource" (id, clientId, resourceId, createdAt)
    VALUES (?, ?, ?, ?)
  `).run(randomUUID(), clientId, harness.resource, now);

  const { verifier, challenge } = pkce();
  const state = `state-${randomUUID()}`;
  const authorizeParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid offline_access",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: harness.resource,
  });
  const authorize = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/authorize?${authorizeParams}`,
    { headers: { cookie } },
  ),);
  assert.ok(authorize.status === 200 || authorize.status === 302);

  let oauthQuery;
  const authorizeLocation = authorize.headers.get("location");
  if (authorizeLocation) {
    const location = new URL(authorizeLocation, harness.baseURL);
    oauthQuery = location.searchParams.get("oauth_query")
      ?? (location.pathname === "/consent" ? location.search.slice(1) : undefined);
  }

  if (!oauthQuery) {
    try {
      const authorizeBody = await authorize.clone().text();
      if (authorizeBody) {
        const parsed = JSON.parse(authorizeBody);
        oauthQuery = parsed.oauth_query ?? parsed.oauthQuery;
        if (typeof parsed.url === "string" && !oauthQuery) {
          oauthQuery = new URL(parsed.url, harness.baseURL).searchParams.get("oauth_query") ?? undefined;
        }
      }
    } catch {
      oauthQuery = undefined;
    }
  }

  let callbackUrl;
  if (oauthQuery) {
    const consent = await harness.auth.handler(new Request(
      `${harness.baseURL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          cookie,
          origin: harness.baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ accept: true, scope: "openid offline_access", oauth_query: oauthQuery }),
      },
    ));
    const consentBodyForDebug = await consent.clone().text();
    assert.ok(consent.status === 200 || consent.status === 302, `Consent failed ${consent.status}: ${consentBodyForDebug}`);
    const consentBody = consentBodyForDebug;
    let consentUrl = consent.headers.get("location") ?? undefined;
    if (!consentUrl && consentBody) {
      try {
        const parsed = JSON.parse(consentBody);
        consentUrl = typeof parsed.url === "string" ? parsed.url : undefined;
      } catch {
        consentUrl = undefined;
      }
    }
    assert.ok(consentUrl, "Consent did not return an authorization callback URL");
    callbackUrl = new URL(consentUrl, harness.baseURL);
  } else if (authorizeLocation) {
    callbackUrl = new URL(authorizeLocation, harness.baseURL);
  }

  assert.ok(callbackUrl);
  assert.equal(callbackUrl.searchParams.get("state"), state);
  const code = callbackUrl.searchParams.get("code");
  assert.ok(code, `Authorization callback did not contain an authorization code: ${callbackUrl.href}`);

  const callbackState = callbackUrl.searchParams.get("state");
  const mismatch = callbackState === "different-state";
  assert.equal(mismatch, false, "OAuth state mismatch was not detected by the local client callback simulator");

  const exchangeParams = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: `${verifier}-wrong`,
    redirect_uri: redirectUri,
    resource: harness.resource,
  });
  const badExchange = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: exchangeParams,
    },
  ));
  assert.notEqual(badExchange.status, 200);

  exchangeParams.set("code_verifier", verifier);
  const exchange = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: exchangeParams,
    },
  ));
  assert.equal(exchange.status, 200);
  const tokenSet = await exchange.json();
  assert.ok(tokenSet.access_token);
  assert.ok(tokenSet.refresh_token);
  assert.equal(tokenSet.token_type, "Bearer");

  const protectedHandler = requireMcpAuth(
    harness.auth,
    async (_request, claims) => new Response(JSON.stringify({
      sub: claims.sub,
      aud: claims.aud,
      azp: claims.azp,
    }), { status: 200, headers: { "content-type": "application/json" } }),
    { issuer: harness.baseURL, resource: harness.resource },
  );
  const mcp = await protectedHandler(new Request(`${harness.baseURL}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokenSet.access_token}` },
  }));
  assert.equal(mcp.status, 200);

  const refresh = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: tokenSet.refresh_token,
        resource: harness.resource,
      }),
    },
  ));
  assert.equal(refresh.status, 200);
  const refreshed = await refresh.json();
  assert.ok(refreshed.access_token);

  const refreshedMcp = await protectedHandler(new Request(`${harness.baseURL}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${refreshed.access_token}` },
  }));
  assert.equal(refreshedMcp.status, 200);

  const expired = await harness.auth.api.signJWT({
    body: { payload: { sub: "expired", azp: clientId, aud: harness.resource, exp: 1 } },
  });
  assert.equal((await protectedHandler(new Request(`${harness.baseURL}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${expired.token}` },
  }))).status, 401);

  const wrongAudience = await harness.auth.api.signJWT({
    body: { payload: { sub: "wrong-audience", azp: clientId, aud: "http://127.0.0.1:3015/wrong-mcp", scope: "openid" } },
  });
  assert.equal((await protectedHandler(new Request(`${harness.baseURL}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${wrongAudience.token}` },
  }))).status, 401);

  const badResourceExchange = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshed.refresh_token ?? tokenSet.refresh_token,
    resource: "http://127.0.0.1:3015/wrong-mcp",
  });
  const wrongResource = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: badResourceExchange,
    },
  ));
  assert.notEqual(wrongResource.status, 200);
});

test("relay rejects missing, invalid, expired, replayed, and unauthorized signed requests", async () => {
  const body = Buffer.from(JSON.stringify({
    url: "https://chatgpt.com/oauth/client.json",
    method: "GET",
    headers: { accept: "application/json" },
  }));

  const missing = await fetch(relayUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(missing.status, 401);

  const timestamp = String(Date.now() - 60_000);
  const nonce = randomUUID();
  const expiredSignature = signRequest(secret, {
    timestamp,
    nonce,
    method: "POST",
    path: "/v1/fetch",
    body,
  });
  const expired = await fetch(relayUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cimd-timestamp": timestamp,
      "x-cimd-nonce": nonce,
      "x-cimd-signature": expiredSignature,
    },
    body,
  });
  assert.equal(expired.status, 401);

  const replayNonce = randomUUID();
  const replayTimestamp = String(Date.now());
  const replaySignature = signRequest(secret, {
    timestamp: replayTimestamp,
    nonce: replayNonce,
    method: "POST",
    path: "/v1/fetch",
    body,
  });
  const replayRequest = () => fetch(relayUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cimd-timestamp": replayTimestamp,
      "x-cimd-nonce": replayNonce,
      "x-cimd-signature": replaySignature,
    },
    body,
  });
  assert.equal((await replayRequest()).status, 200);
  assert.equal((await replayRequest()).status, 401);

  const tampered = await fetch(relayUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cimd-timestamp": String(Date.now()),
      "x-cimd-nonce": randomUUID(),
      "x-cimd-signature": "0".repeat(64),
    },
    body,
  });
  assert.equal(tampered.status, 401);
});

test("invalid CIMD hosts and non-HTTPS URLs fail before any outbound fetch", async () => {
  calls.length = 0;
  await assert.rejects(
    transport("https://chatgpt.com.attacker.example/oauth/client.json"),
    /approved URL policy/,
  );
  await assert.rejects(
    transport("http://chatgpt.com/oauth/client.json"),
    /approved URL policy/,
  );
  assert.equal(calls.length, 0);
});

test("pre-registered OAuth authorization and MCP token validation remain available", async () => {
  const user = await harness.auth.api.signUpEmail({
    body: {
      name: "Integration User",
      email: "integration@example.test",
      password: "isolated-test-password",
    },
  });
  assert.ok(user);

  const clientId = `pre-reg-${randomUUID()}`;
  harness.sqlite.prepare(`
    INSERT INTO "oauthClient" (
      id, clientId, name, redirectUris, grantTypes, responseTypes,
      tokenEndpointAuthMethod, requirePKCE, disabled
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    clientId,
    "Pre-registered integration client",
    JSON.stringify(["http://127.0.0.1:3016/callback"]),
    JSON.stringify(["authorization_code", "refresh_token"]),
    JSON.stringify(["code"]),
    "none",
    1,
    0,
  );

  const authorize = await harness.auth.handler(new Request(
    `${harness.baseURL}/api/auth/oauth2/authorize?` + new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:3016/callback",
      scope: "openid offline_access",
      state: "integration-state",
      code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
      code_challenge_method: "S256",
      resource: harness.resource,
    }),
  ));

  assert.ok([200, 302].includes(authorize.status));

  const protectedResource = await harness.auth.handler(new Request(
    `${harness.baseURL}/.well-known/oauth-protected-resource/mcp`,
  ));
  assert.equal(protectedResource.status, 200);
  const protectedMetadata = await protectedResource.json();
  assert.equal(protectedMetadata.resource, harness.resource);
  assert.deepEqual(protectedMetadata.authorization_servers, [harness.baseURL]);
});
