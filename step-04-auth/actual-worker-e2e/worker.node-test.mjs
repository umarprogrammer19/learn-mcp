import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createCimdServiceHandler } from "../cimd-node-service/dist/server.js";

const ROOT = resolve(import.meta.dirname, "..");
const WORKER_ORIGIN = "http://localhost:8790";
const RELAY_ENDPOINT = "http://127.0.0.1:8788/v1/nonproduction/fetch";
const NONCE_ENDPOINT = `${WORKER_ORIGIN}/internal/nonproduction/relay-nonce`;
const TOKEN_ENDPOINT = `${WORKER_ORIGIN}/api/auth/oauth2/token`;
const RESOURCE = `${WORKER_ORIGIN}/mcp`;
const CHATGPT_CLIENT_ID = "https://chatgpt.com/oauth/client.json";
const CHATGPT_REDIRECT_URI = "https://chatgpt.com/connector_platform_oauth_redirect";
const CLAUDE_CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const RELAY_SECRET = randomBytes(32).toString("base64url");
const NONCE_SECRET = randomBytes(32).toString("base64url");
const TEST_EMAIL = `worker-e2e-${randomUUID()}@example.test`;
const TEST_PASSWORD = `e2e-${randomBytes(18).toString("base64url")}`;

let tempDirectory;
let envFile;
let persistenceDirectory;
let relay;
let worker;
let relayRequests = [];
let workerOutput = "";
let clientPrivateKey;
let clientPublicJwk;
let clientKeyId;

const metadataDocuments = new Map([
  [CHATGPT_CLIENT_ID, {
    client_id: CHATGPT_CLIENT_ID,
    client_name: "Disposable actual Worker OAuth test client",
    redirect_uris: [CHATGPT_REDIRECT_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    jwks_uri: "https://chatgpt.com/oauth/jwks.json",
  }],
  [CLAUDE_CLIENT_ID, {
    client_id: CLAUDE_CLIENT_ID,
    client_name: "Disposable Claude metadata discovery test",
    redirect_uris: [CLAUDE_REDIRECT_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }],
]);

function command(args, label) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

function wrangler(args, label) {
  return command([
    join(ROOT, "node_modules/wrangler/bin/wrangler.js"),
    ...args,
  ], label);
}

function startRelay() {
  relay = createServer(createCimdServiceHandler({
    path: "/v1/nonproduction/fetch",
    secret: RELAY_SECRET,
    nonceEndpoint: NONCE_ENDPOINT,
    nonceSecret: NONCE_SECRET,
    fetchResource: async (url, init) => {
      relayRequests.push({ url: url.href, method: init.method });
      if (url.href === CHATGPT_CLIENT_ID || url.href === CLAUDE_CLIENT_ID) {
        const document = metadataDocuments.get(url.href);
        if (!document) return Response.json({ error: "Unknown fixture" }, { status: 404 });
        return Response.json(document, {
          headers: { "cache-control": "public, max-age=60" },
        });
      }
      if (url.href === "https://chatgpt.com/oauth/jwks.json") {
        return Response.json({ keys: [clientPublicJwk] }, {
          headers: { "cache-control": "public, max-age=60" },
        });
      }
      return Response.json({ error: "Unexpected fixture URL" }, { status: 404 });
    },
  }));
  return new Promise((resolveListen, reject) => {
    relay.once("error", reject);
    relay.listen(8788, "127.0.0.1", resolveListen);
  });
}

async function stopRelay() {
  if (!relay?.listening) return;
  const closed = new Promise((resolveClose, reject) => {
    relay.close((error) => error ? reject(error) : resolveClose());
  });
  relay.closeAllConnections();
  await closed;
}

function startWorker() {
  workerOutput = "";
  worker = spawn(process.execPath, [
    join(ROOT, "node_modules/wrangler/bin/wrangler.js"),
    "dev",
    "--config", "wrangler.dev.jsonc",
    "--ip", "127.0.0.1",
    "--port", "8790",
    "--persist-to", persistenceDirectory,
    "--env-file", envFile,
    "--show-interactive-dev-session=false",
  ], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker.stdout.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; });
  worker.stderr.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; });
  return new Promise(async (resolveReady, reject) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (worker.exitCode !== null) {
        reject(new Error(`Wrangler exited before startup:\n${workerOutput.slice(-4000)}`));
        return;
      }
      try {
        const response = await fetch(`${WORKER_ORIGIN}/.well-known/oauth-authorization-server`);
        if (response.status === 200) {
          resolveReady();
          return;
        }
      } catch {
        // The listener has not opened yet.
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
    }
    reject(new Error(`Wrangler did not become ready:\n${workerOutput.slice(-4000)}`));
  });
}

async function stopWorker() {
  if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = new Promise((resolveExit) => worker.once("exit", resolveExit));
  worker.kill("SIGINT");
  await Promise.race([
    exited,
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000)),
  ]);
  if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
}

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function cookieFrom(response) {
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.length > 0, "Sign-up response did not set a session cookie");
  return cookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");
}

function consentQueryFrom(html) {
  const match = html.match(/data-oauth-query="([^"]*)"/);
  assert.ok(match, "Consent page did not include its signed OAuth query");
  return match[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

async function signClientAssertion(clientId = CHATGPT_CLIENT_ID) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: clientKeyId, typ: "JWT" })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(TOKEN_ENDPOINT)
    .setIssuedAt()
    .setExpirationTime("5m")
    .setJti(randomUUID())
    .sign(clientPrivateKey);
}

function addClientAssertion(params, clientId = CHATGPT_CLIENT_ID) {
  return signClientAssertion(clientId).then((assertion) => {
    params.set("client_id", clientId);
    params.set("client_assertion_type", ASSERTION_TYPE);
    params.set("client_assertion", assertion);
  });
}

async function oauthAuthorizationCode(cookie, state) {
  const { verifier, challenge } = pkce();
  const authorizeParams = new URLSearchParams({
    response_type: "code",
    client_id: CHATGPT_CLIENT_ID,
    redirect_uri: CHATGPT_REDIRECT_URI,
    scope: "openid offline_access",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const authorize = await fetch(
    `${WORKER_ORIGIN}/api/auth/oauth2/authorize?${authorizeParams}`,
    { headers: { cookie } },
  );
  assert.ok([200, 302].includes(authorize.status), `Authorization failed: ${authorize.status}`);
  let authorizeLocation = authorize.headers.get("location");
  if (!authorizeLocation) {
    const body = await authorize.clone().text();
    try {
      const result = JSON.parse(body);
      if (typeof result.url === "string") authorizeLocation = result.url;
    } catch {
      // Include a bounded response excerpt in the assertion below.
    }
    assert.ok(authorizeLocation, `Authorization did not return a consent URL: ${body.slice(0, 1000)}`);
  }
  const consentPage = await fetch(new URL(authorizeLocation, WORKER_ORIGIN), {
    headers: { cookie },
  });
  assert.equal(consentPage.status, 200);
  const oauthQuery = consentQueryFrom(await consentPage.text());
  const consent = await fetch(`${WORKER_ORIGIN}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      cookie,
      origin: WORKER_ORIGIN,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      accept: true,
      scope: "openid offline_access",
      oauth_query: oauthQuery,
    }),
  });
  assert.equal(consent.status, 200, `Consent failed: ${await consent.clone().text()}`);
  const consentResult = await consent.json();
  assert.equal(typeof consentResult.url, "string", "Consent did not return the client callback URL");
  const callback = new URL(consentResult.url, WORKER_ORIGIN);
  assert.equal(callback.searchParams.get("state"), state, "OAuth callback state did not match the request");
  const code = callback.searchParams.get("code");
  assert.ok(code, "OAuth callback did not contain an authorization code");

  const invalidResourceParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: CHATGPT_REDIRECT_URI,
    code_verifier: verifier,
    resource: `${WORKER_ORIGIN}/wrong-resource`,
  });
  await addClientAssertion(invalidResourceParams);
  const wrongResource = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: invalidResourceParams,
  });
  assert.notEqual(wrongResource.status, 200, "Wrong resource was accepted for token exchange");

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: CHATGPT_REDIRECT_URI,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  await addClientAssertion(tokenParams);
  const exchange = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenParams,
  });
  const tokenSet = await exchange.json();
  assert.equal(exchange.status, 200, `Code exchange failed: ${JSON.stringify(tokenSet)}`);
  assert.ok(tokenSet.access_token);
  assert.ok(tokenSet.refresh_token);
  assert.equal(tokenSet.token_type, "Bearer");

  return { tokenSet, verifier, callback, state };
}

async function connectMcp(accessToken) {
  const client = new Client(
    { name: "step-04-actual-worker-e2e", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", WORKER_ORIGIN), {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${accessToken}`);
      headers.set("host", "localhost:8790");
      return fetch(input, { ...init, headers });
    },
  });
  await client.connect(transport);
  return client;
}

before(async () => {
  tempDirectory = mkdtempSync(join(tmpdir(), "step04-actual-worker-e2e-"));
  envFile = join(tempDirectory, "worker.env");
  persistenceDirectory = join(tempDirectory, "wrangler-state");
  writeFileSync(envFile, [
    `BETTER_AUTH_URL=${WORKER_ORIGIN}`,
    `BETTER_AUTH_SECRET=${randomBytes(32).toString("base64url")}`,
    `MIGRATION_SECRET=${randomBytes(32).toString("base64url")}`,
    `CIMD_RELAY_HMAC_SECRET=${RELAY_SECRET}`,
    `RELAY_NONCE_STORE_SECRET=${NONCE_SECRET}`,
    "",
  ].join("\n"), { mode: 0o600 });

  wrangler([
    "d1", "execute", "DB", "--local",
    "--persist-to", persistenceDirectory,
    "--file", "migrations/initial.sql",
    "--config", "wrangler.dev.jsonc",
  ], "Disposable local D1 schema initialization");

  wrangler([
    "d1", "execute", "DB", "--local",
    "--persist-to", persistenceDirectory,
    "--file", "migrations/0002_relay_nonces.sql",
    "--config", "wrangler.dev.jsonc",
  ], "Disposable local D1 relay nonce table initialization");

  const generatedKeys = await generateKeyPair("RS256");
  clientPrivateKey = generatedKeys.privateKey;
  clientPublicJwk = await exportJWK(generatedKeys.publicKey);
  clientKeyId = randomUUID();
  clientPublicJwk.kid = clientKeyId;
  clientPublicJwk.use = "sig";
  clientPublicJwk.alg = "RS256";

  await startRelay();
  await startWorker();
});

after(async () => {
  await stopWorker();
  await stopRelay();
  if (tempDirectory) rmSync(tempDirectory, { recursive: true, force: true });
});

test("the actual Worker completes OAuth/CIMD/JWKS and authenticates tenant tools", async () => {
  const signup = await fetch(`${WORKER_ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      origin: WORKER_ORIGIN,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Disposable Worker E2E User",
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
    }),
  });
  assert.equal(signup.status, 200, `Disposable sign-up failed: ${await signup.clone().text()}`);
  const cookie = cookieFrom(signup);

  const claudeDiscoveryParams = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE_CLIENT_ID,
    redirect_uri: CLAUDE_REDIRECT_URI,
    scope: "openid",
    state: randomUUID(),
    code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const claudeDiscovery = await fetch(
    `${WORKER_ORIGIN}/api/auth/oauth2/authorize?${claudeDiscoveryParams}`,
    { headers: { cookie } },
  );
  assert.ok([200, 302, 400].includes(claudeDiscovery.status));
  assert.ok(relayRequests.some((entry) => entry.url === CLAUDE_CLIENT_ID));

  relayRequests = [];
  const { tokenSet, callback, state } = await oauthAuthorizationCode(
    cookie,
    `worker-e2e-${randomUUID()}`,
  );
  assert.equal(callback.searchParams.get("state"), state);
  assert.ok(relayRequests.some((entry) => entry.url === CHATGPT_CLIENT_ID));
  assert.ok(
    relayRequests.some((entry) => entry.url === "https://chatgpt.com/oauth/jwks.json"),
    "JWKS retrieval did not pass through the signed relay during token processing",
  );

  const firstClient = await connectMcp(tokenSet.access_token);
  const created = await firstClient.callTool({
    name: "create_note",
    arguments: {
      title: "OAuth-issued token note",
      body: "Created through the actual Worker OAuth flow.",
      type: "reference",
      tags: ["e2e"],
    },
  });
  assert.equal(created.isError, undefined);
  const note = created.structuredContent;
  assert.ok(note?.id);
  const listed = await firstClient.callTool({
    name: "list_notes",
    arguments: { limit: 1 },
  });
  assert.equal(listed.isError, undefined);
  assert.equal(listed.structuredContent?.notes?.[0]?.id, note.id);
  const members = await firstClient.callTool({
    name: "list_company_members",
    arguments: {},
  });
  assert.equal(members.isError, undefined);
  assert.ok(members.structuredContent?.members?.some((member) => member.role === "admin"));
  await firstClient.close();

  const refreshParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokenSet.refresh_token,
    resource: RESOURCE,
  });
  await addClientAssertion(refreshParams);
  const refresh = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: refreshParams,
  });
  const refreshed = await refresh.json();
  assert.equal(refresh.status, 200, `Refresh exchange failed: ${JSON.stringify(refreshed)}`);
  assert.ok(refreshed.access_token);
  assert.ok(refreshed.refresh_token);

  const refreshedClient = await connectMcp(refreshed.access_token);
  const readAfterRefresh = await refreshedClient.callTool({
    name: "get_note",
    arguments: { id: note.id },
  });
  assert.equal(readAfterRefresh.isError, undefined);
  assert.equal(readAfterRefresh.structuredContent?.id, note.id);
  await refreshedClient.close();

  const invalidToken = await fetch(`${WORKER_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      authorization: "Bearer not.a.valid.token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      host: "localhost:8790",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
  assert.equal(invalidToken.status, 401);
});

test("the actual Worker and relay reject invalid metadata, bad signatures, and relay outages", async () => {
  const invalidMetadata = new URLSearchParams({
    response_type: "code",
    client_id: "https://chatgpt.com.attacker.example/oauth/client.json",
    redirect_uri: CHATGPT_REDIRECT_URI,
    scope: "openid",
    state: randomUUID(),
    code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const before = relayRequests.length;
  const rejectedMetadata = await fetch(
    `${WORKER_ORIGIN}/api/auth/oauth2/authorize?${invalidMetadata}`,
  );
  assert.ok(rejectedMetadata.status >= 400);
  assert.equal(relayRequests.length, before, "Invalid metadata URL reached the relay");

  const body = Buffer.from(JSON.stringify({
    url: CHATGPT_CLIENT_ID,
    method: "GET",
    headers: {},
  }));
  const badSignature = await fetch(RELAY_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cimd-timestamp": String(Date.now()),
      "x-cimd-nonce": randomUUID(),
      "x-cimd-signature": "0".repeat(64),
    },
    body,
  });
  assert.equal(badSignature.status, 401);

  await stopRelay();
  const unavailable = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE_CLIENT_ID,
    redirect_uri: CLAUDE_REDIRECT_URI,
    scope: "openid",
    state: randomUUID(),
    code_challenge: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_",
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const relayDown = await fetch(
    `${WORKER_ORIGIN}/api/auth/oauth2/authorize?${unavailable}`,
  );
  assert.ok(relayDown.status >= 400, `Unavailable relay was accepted: ${relayDown.status}`);
  await startRelay();
});
