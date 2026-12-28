import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { hashPassword as baHashPassword, verifyPassword as baVerifyPassword } from "../../../step-09-generative-ui-mcp-apps/node_modules/better-auth/dist/crypto/index.mjs";
import { hashPasswordScrypt, verifyPasswordScrypt } from "../dist/kdf.js";
import { createCimdServiceHandler, resolveRuntimeConfig } from "../dist/server.js";

function freshSecret() {
  return randomBytes(32).toString("base64url");
}

function signHeaders(secret, method, path, bodyText, nowMs = Date.now()) {
  const timestamp = String(nowMs);
  const nonce = randomUUID();
  const correlationId = randomUUID();
  const bodyHash = createHash("sha256").update(bodyText).digest("hex");
  const canonical = `${timestamp}\n${nonce}\n${correlationId}\n${method}\n${path}\n${bodyHash}`;
  const signature = createHmac("sha256", secret).update(canonical).digest("hex");
  return {
    "content-type": "application/json",
    "x-cimd-timestamp": timestamp,
    "x-cimd-nonce": nonce,
    "x-cimd-correlation-id": correlationId,
    "x-cimd-signature": signature,
  };
}

function createMemoryNonceFetcher(seen = new Set(), fail = false) {
  return async (_url, init) => {
    if (fail) throw new Error("D1 unavailable");
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    if (seen.has(parsed.nonce)) {
      return new Response(JSON.stringify({ reserved: false }), { status: 409 });
    }
    seen.add(parsed.nonce);
    return new Response(JSON.stringify({ reserved: true }), { status: 201 });
  };
}

async function invokeHandler(handler, path, headers, bodyText) {
  const { createServer } = await import("node:http");
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: "POST",
      headers,
      body: bodyText,
    });
    return { status: res.status, text: await res.text(), headers: res.headers };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("Render scrypt KDF is byte-for-byte compatible with Better Auth 1.7.30", async () => {
  const pw = "Correct-Horse-Battery-Staple-2026!";
  const renderHash = await hashPasswordScrypt(pw);
  assert.match(renderHash, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
  assert.equal(await baVerifyPassword({ password: pw, hash: renderHash }), true);
  assert.equal(await baVerifyPassword({ password: "wrong-password", hash: renderHash }), false);

  const baHash = await baHashPassword(pw);
  assert.equal(await verifyPasswordScrypt(pw, baHash), true);
  assert.equal(await verifyPasswordScrypt("wrong-password", baHash), false);
  assert.equal(await verifyPasswordScrypt(pw, "not-a-valid-hash"), false);
});

test("Step 09 KDF routes remain disabled unless PASSWORD_KDF_HMAC_SECRET_STEP_09 is configured", () => {
  const cfgWithoutKdf = resolveRuntimeConfig({
    CIMD_RELAY_HMAC_SECRET_STEP_09: freshSecret(),
    CIMD_RELAY_NONCE_URL_STEP_09: "https://example.workers.dev/internal/production/relay-nonce",
    CIMD_RELAY_NONCE_SECRET_STEP_09: freshSecret(),
  });
  assert.equal(cfgWithoutKdf.routes.some((r) => r.path.includes("/kdf/")), false);

  assert.throws(
    () =>
      resolveRuntimeConfig({
        CIMD_RELAY_HMAC_SECRET: freshSecret(),
        CIMD_RELAY_NONCE_URL: "https://example.workers.dev/internal/production/relay-nonce",
        CIMD_RELAY_NONCE_SECRET: freshSecret(),
        PASSWORD_KDF_HMAC_SECRET_STEP_09: freshSecret(),
      }),
    /Step 09 KDF routes require/,
  );

  const cfgWithKdf = resolveRuntimeConfig({
    CIMD_RELAY_HMAC_SECRET_STEP_09: freshSecret(),
    CIMD_RELAY_NONCE_URL_STEP_09: "https://example.workers.dev/internal/production/relay-nonce",
    CIMD_RELAY_NONCE_SECRET_STEP_09: freshSecret(),
    PASSWORD_KDF_HMAC_SECRET_STEP_09: freshSecret(),
  });
  assert.deepEqual(
    cfgWithKdf.routes.filter((r) => r.path.includes("/kdf/")).map((r) => r.path).sort(),
    ["/v1/step-09/kdf/hash", "/v1/step-09/kdf/verify"],
  );
});

test("KDF endpoints enforce HMAC, replay protection, strict validation, rate limits, and zero secret logging", async () => {
  const kdfSecret = freshSecret();
  const nonceSecret = freshSecret();
  const seen = new Set();
  const logs = [];
  const handler = createCimdServiceHandler({
    kdfRateLimitMax: 4,
    kdfRateLimitWindowMs: 60_000,
    logAccepted: (ev) => logs.push(JSON.stringify(ev)),
    routes: [
      {
        path: "/v1/step-09/kdf/hash",
        kind: "kdf-hash",
        hmacSecret: kdfSecret,
        nonceEndpoint: "http://127.0.0.1:8787/internal/production/relay-nonce",
        nonceSecret,
        nonceFetcher: createMemoryNonceFetcher(seen),
      },
      {
        path: "/v1/step-09/kdf/verify",
        kind: "kdf-verify",
        hmacSecret: kdfSecret,
        nonceEndpoint: "http://127.0.0.1:8787/internal/production/relay-nonce",
        nonceSecret,
        nonceFetcher: createMemoryNonceFetcher(seen),
      },
    ],
  });

  const pw = "SuperSecretKdfPassword#99";
  const hashBody = JSON.stringify({ password: pw });
  const hashHeaders = signHeaders(kdfSecret, "POST", "/v1/step-09/kdf/hash", hashBody);
  const hashRes = await invokeHandler(handler, "/v1/step-09/kdf/hash", hashHeaders, hashBody);
  assert.equal(hashRes.status, 200);
  assert.equal(hashRes.headers.get("cache-control"), "no-store");
  const { hash } = JSON.parse(hashRes.text);
  assert.match(hash, /^[0-9a-f]{32}:[0-9a-f]{128}$/);

  // Replay with same nonce/signature fails closed (401)
  const replayRes = await invokeHandler(handler, "/v1/step-09/kdf/hash", hashHeaders, hashBody);
  assert.equal(replayRes.status, 401);

  // Invalid HMAC fails (401)
  const badHeaders = signHeaders(freshSecret(), "POST", "/v1/step-09/kdf/hash", hashBody);
  const badRes = await invokeHandler(handler, "/v1/step-09/kdf/hash", badHeaders, hashBody);
  assert.equal(badRes.status, 401);

  // Valid verify
  const verifyBody = JSON.stringify({ password: pw, hash });
  const verifyRes = await invokeHandler(
    handler,
    "/v1/step-09/kdf/verify",
    signHeaders(kdfSecret, "POST", "/v1/step-09/kdf/verify", verifyBody),
    verifyBody,
  );
  assert.equal(verifyRes.status, 200);
  assert.equal(JSON.parse(verifyRes.text).valid, true);

  // Wrong password verify
  const wrongBody = JSON.stringify({ password: "wrong-password-123", hash });
  const wrongRes = await invokeHandler(
    handler,
    "/v1/step-09/kdf/verify",
    signHeaders(kdfSecret, "POST", "/v1/step-09/kdf/verify", wrongBody),
    wrongBody,
  );
  assert.equal(wrongRes.status, 200);
  assert.equal(JSON.parse(wrongRes.text).valid, false);

  // Malformed payload rejected (400)
  const badShapeBody = JSON.stringify({ password: pw, extra: "nope" });
  const badShapeRes = await invokeHandler(
    handler,
    "/v1/step-09/kdf/hash",
    signHeaders(kdfSecret, "POST", "/v1/step-09/kdf/hash", badShapeBody),
    badShapeBody,
  );
  assert.equal(badShapeRes.status, 400);

  // 5th accepted request hits sliding-window rate limit (429)
  const rateRes = await invokeHandler(
    handler,
    "/v1/step-09/kdf/hash",
    signHeaders(kdfSecret, "POST", "/v1/step-09/kdf/hash", hashBody),
    hashBody,
  );
  assert.equal(rateRes.status, 429);

  // Verify no sensitive data appears in logs
  const joinedLogs = logs.join("\n");
  assert.equal(joinedLogs.includes(pw), false);
  assert.equal(joinedLogs.includes(hash), false);
  assert.equal(joinedLogs.includes(kdfSecret), false);
  assert.equal(joinedLogs.includes(nonceSecret), false);
});

test("KDF fails closed with 503 when D1 nonce store is unavailable", async () => {
  const kdfSecret = freshSecret();
  const handler = createCimdServiceHandler({
    routes: [
      {
        path: "/v1/step-09/kdf/hash",
        kind: "kdf-hash",
        hmacSecret: kdfSecret,
        nonceEndpoint: "http://127.0.0.1:8787/internal/production/relay-nonce",
        nonceSecret: freshSecret(),
        nonceFetcher: createMemoryNonceFetcher(new Set(), true),
      },
    ],
  });
  const body = JSON.stringify({ password: "AnyPassword12345" });
  const res = await invokeHandler(
    handler,
    "/v1/step-09/kdf/hash",
    signHeaders(kdfSecret, "POST", "/v1/step-09/kdf/hash", body),
    body,
  );
  assert.equal(res.status, 503);
});

test("Step 18 staging routes require complete env vars and preserve existing step routes", () => {
  assert.throws(
    () =>
      resolveRuntimeConfig({
        CIMD_RELAY_HMAC_SECRET_STEP_18_STAGING: freshSecret(),
        CIMD_RELAY_NONCE_URL_STEP_18_STAGING:
          "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/internal/nonproduction/relay-nonce",
      }),
    /Step 18 staging relay route requires/,
  );

  assert.throws(
    () =>
      resolveRuntimeConfig({
        CIMD_RELAY_HMAC_SECRET_STEP_17: freshSecret(),
        CIMD_RELAY_NONCE_URL_STEP_17:
          "https://learn-mcp-step-17.fde-hackathon-second.workers.dev/internal/production/relay-nonce",
        CIMD_RELAY_NONCE_SECRET_STEP_17: freshSecret(),
        PASSWORD_KDF_HMAC_SECRET_STEP_18_STAGING: freshSecret(),
      }),
    /Step 18 staging KDF routes require/,
  );

  const cfg = resolveRuntimeConfig({
    CIMD_RELAY_HMAC_SECRET_STEP_17: freshSecret(),
    CIMD_RELAY_NONCE_URL_STEP_17:
      "https://learn-mcp-step-17.fde-hackathon-second.workers.dev/internal/production/relay-nonce",
    CIMD_RELAY_NONCE_SECRET_STEP_17: freshSecret(),
    PASSWORD_KDF_HMAC_SECRET_STEP_17: freshSecret(),
    CIMD_RELAY_HMAC_SECRET_STEP_18_STAGING: freshSecret(),
    CIMD_RELAY_NONCE_URL_STEP_18_STAGING:
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/internal/nonproduction/relay-nonce",
    CIMD_RELAY_NONCE_SECRET_STEP_18_STAGING: freshSecret(),
    PASSWORD_KDF_HMAC_SECRET_STEP_18_STAGING: freshSecret(),
  });

  assert.deepEqual(
    cfg.routes.map((r) => r.path).sort(),
    [
      "/v1/step-17/fetch",
      "/v1/step-17/kdf/hash",
      "/v1/step-17/kdf/verify",
      "/v1/step-18-staging/fetch",
      "/v1/step-18-staging/kdf/hash",
      "/v1/step-18-staging/kdf/verify",
    ],
  );
});

test("Step 18 staging fetch and KDF routes enforce HMAC, replay protection, and valid execution", async () => {
  const fetchSecret = freshSecret();
  const kdfSecret = freshSecret();
  const nonceSecret = freshSecret();
  const seen = new Set();
  const handler = createCimdServiceHandler({
    fetchResource: async () =>
      new Response(JSON.stringify({ client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    routes: [
      {
        path: "/v1/step-18-staging/fetch",
        hmacSecret: fetchSecret,
        nonceEndpoint: "http://127.0.0.1:8787/internal/nonproduction/relay-nonce",
        nonceSecret,
        nonceFetcher: createMemoryNonceFetcher(seen),
      },
      {
        path: "/v1/step-18-staging/kdf/hash",
        kind: "kdf-hash",
        hmacSecret: kdfSecret,
        nonceEndpoint: "http://127.0.0.1:8787/internal/nonproduction/relay-nonce",
        nonceSecret,
        nonceFetcher: createMemoryNonceFetcher(seen),
      },
      {
        path: "/v1/step-18-staging/kdf/verify",
        kind: "kdf-verify",
        hmacSecret: kdfSecret,
        nonceEndpoint: "http://127.0.0.1:8787/internal/nonproduction/relay-nonce",
        nonceSecret,
        nonceFetcher: createMemoryNonceFetcher(seen),
      },
    ],
  });

  // Valid fetch
  const fetchBody = JSON.stringify({
    url: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    method: "GET",
    headers: { accept: "application/json" },
  });
  const fetchHeaders = signHeaders(fetchSecret, "POST", "/v1/step-18-staging/fetch", fetchBody);
  const fetchRes = await invokeHandler(handler, "/v1/step-18-staging/fetch", fetchHeaders, fetchBody);
  assert.equal(fetchRes.status, 200);

  // Duplicate nonce on fetch rejected (401)
  const fetchReplay = await invokeHandler(handler, "/v1/step-18-staging/fetch", fetchHeaders, fetchBody);
  assert.equal(fetchReplay.status, 401);

  // Invalid HMAC on fetch rejected (401)
  const fetchBad = await invokeHandler(
    handler,
    "/v1/step-18-staging/fetch",
    signHeaders(freshSecret(), "POST", "/v1/step-18-staging/fetch", fetchBody),
    fetchBody,
  );
  assert.equal(fetchBad.status, 401);

  // Valid KDF hash + verify
  const pw = "StagingRelayTestPassword#18";
  const hashBody = JSON.stringify({ password: pw });
  const hashHeaders = signHeaders(kdfSecret, "POST", "/v1/step-18-staging/kdf/hash", hashBody);
  const hashRes = await invokeHandler(handler, "/v1/step-18-staging/kdf/hash", hashHeaders, hashBody);
  assert.equal(hashRes.status, 200);
  const { hash } = JSON.parse(hashRes.text);
  assert.match(hash, /^[0-9a-f]{32}:[0-9a-f]{128}$/);

  // Duplicate nonce on KDF rejected (401)
  const kdfReplay = await invokeHandler(handler, "/v1/step-18-staging/kdf/hash", hashHeaders, hashBody);
  assert.equal(kdfReplay.status, 401);

  // Invalid HMAC on KDF rejected (401)
  const kdfBad = await invokeHandler(
    handler,
    "/v1/step-18-staging/kdf/hash",
    signHeaders(freshSecret(), "POST", "/v1/step-18-staging/kdf/hash", hashBody),
    hashBody,
  );
  assert.equal(kdfBad.status, 401);

  const verifyBody = JSON.stringify({ password: pw, hash });
  const verifyRes = await invokeHandler(
    handler,
    "/v1/step-18-staging/kdf/verify",
    signHeaders(kdfSecret, "POST", "/v1/step-18-staging/kdf/verify", verifyBody),
    verifyBody,
  );
  assert.equal(verifyRes.status, 200);
  assert.equal(JSON.parse(verifyRes.text).valid, true);
});
