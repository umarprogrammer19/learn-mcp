import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createCimdRelayTransport } from "../dist/worker-client.js";
import { createCimdService, createCimdServiceHandler } from "../dist/server.js";
import { signRequest } from "../dist/protocol.js";
import { selectRequestHeaders, validateTarget } from "../dist/policy.js";

const secret = randomBytes(32).toString("base64url");
const chatGptMetadata = "https://chatgpt.com/oauth/client.json";
const relayAuthHeader = "x-cimd-relay-auth";

let server;
let endpoint;
let fetchResource;
let calls;
let acceptedEvents;

function sendOversizedHeader(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(port, "127.0.0.1");
    const chunks = [];
    socket.on("connect", () => {
      socket.write(
        `POST /v1/fetch HTTP/1.1\r\nHost: localhost\r\nX-Pad: ${"a".repeat(64 * 1024)}\r\n\r\n`,
      );
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.on("error", reject);
  });
}

function buildSignedRequest({
  url = chatGptMetadata,
  method = "GET",
  headers = {},
  nonce = randomUUID(),
  correlationId = randomUUID(),
  correlationHeaderId = correlationId,
  timestamp = String(Date.now()),
  bodyOverride,
  signatureOverride,
} = {}) {
  const body = bodyOverride ?? Buffer.from(JSON.stringify({ url, method, headers }));
  const signature = signatureOverride ?? signRequest(secret, {
    timestamp,
    nonce,
    correlationId,
    method: "POST",
    path: "/v1/fetch",
    body,
  });
  return fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cimd-timestamp": timestamp,
      "x-cimd-nonce": nonce,
      "x-cimd-signature": signature,
      "x-cimd-correlation-id": correlationHeaderId,
    },
    body,
    redirect: "manual",
  });
}

before(async () => {
  calls = [];
  acceptedEvents = [];
  fetchResource = async (url, init) => {
    calls.push({ url: url.href, init });
    return new Response('{"client_name":"test"}', {
      status: 200,
      headers: {
        "cache-control": "public, max-age=60",
        connection: "keep-alive, x-internal",
        "content-type": "application/json",
        etag: '"client-v1"',
        "x-internal": "not-forwarded",
        "x-cimd-relay-stage": "node-parser",
      },
    });
  };
  server = createServer(createCimdServiceHandler({
    secret,
    fetchResource: (...args) => fetchResource(...args),
    logAccepted: (event) => acceptedEvents.push(event),
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${server.address().port}/v1/fetch`;
});

after(async () => {
  const closed = new Promise((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()),
  );
  server.closeAllConnections();
  await closed;
});

test("the allowlist permits exact Claude and ChatGPT metadata/JWKS URLs", () => {
  assert.equal(validateTarget(chatGptMetadata, "GET").hostname, "chatgpt.com");
  assert.equal(validateTarget("https://chatgpt.com/oauth/jwks.json", "GET").pathname, "/oauth/jwks.json");
  assert.equal(
    validateTarget("https://claude.ai/oauth/mcp-oauth-client-metadata", "GET").hostname,
    "claude.ai",
  );
  assert.throws(() => validateTarget("https://claude.ai/oauth/unknown", "GET"), TypeError);
});

test("the allowlist rejects suffix spoofing, subdomains, non-HTTPS, userinfo, ports, IPs, and queries", () => {
  const invalid = [
    "https://chatgpt.com.attacker.example/oauth/client.json",
    "https://evil.chatgpt.com/oauth/client.json",
    "http://chatgpt.com/oauth/client.json",
    "https://user@chatgpt.com/oauth/client.json",
    "https://chatgpt.com:444/oauth/client.json",
    "https://127.0.0.1/oauth/client.json",
    "https://chatgpt.com/oauth/client.json?next=https://127.0.0.1",
    "https://chatgpt.com/unapproved",
  ];
  for (const url of invalid) assert.throws(() => validateTarget(url, "GET"), TypeError, url);
  assert.throws(() => validateTarget(chatGptMetadata, "POST"), TypeError);
});

test("only Accept and conditional cache headers are accepted", () => {
  assert.equal(
    selectRequestHeaders({ "if-none-match": '"client-v1"' }).get("if-none-match"),
    '"client-v1"',
  );
  assert.throws(() => selectRequestHeaders({ authorization: "unexpected" }), TypeError);
  assert.throws(
    () => selectRequestHeaders({ "if-none-match": "x\r\nhost:attacker" }),
    TypeError,
  );
});

test("the Worker adapter signs requests and the Node service preserves body and cache headers", async () => {
  calls.length = 0;
  const workerEvents = [];
  let relayRequestHeaders;
  const loggedTransport = createCimdRelayTransport({
    endpoint,
    secret,
    fetcher: (input, init) => {
      relayRequestHeaders = new Headers(init.headers);
      return fetch(input, init);
    },
    log: (event) => workerEvents.push(event),
  });
  const response = await loggedTransport(chatGptMetadata, {
    headers: { accept: "application/json", "if-none-match": '"client-v1"' },
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get(relayAuthHeader), null);
  assert.equal(response.headers.get("etag"), '"client-v1"');
  assert.equal(response.headers.get("cache-control"), "public, max-age=60");
  assert.equal(response.headers.get("x-internal"), null);
  assert.equal(response.headers.get("x-cimd-relay-stage"), null);
  assert.deepEqual(await response.json(), { client_name: "test" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, chatGptMetadata);
  assert.equal(calls[0].init.headers.get("if-none-match"), '"client-v1"');
  assert.equal(calls[0].init.redirect, "manual");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  const relayCorrelationId = relayRequestHeaders.get("x-cimd-correlation-id");
  assert.match(relayCorrelationId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(Object.keys(acceptedEvents.at(-1)).sort(), [
    "correlationId",
    "event",
    "timestamp",
  ]);
  assert.equal(acceptedEvents.at(-1).event, "cimd_relay_request_accepted");
  assert.equal(acceptedEvents.at(-1).correlationId, relayCorrelationId);
  assert.match(acceptedEvents.at(-1).timestamp, /^\d{4}-\d\d-\d\dT/);
  assert.equal(workerEvents.at(-1).event, "cimd_relay_response_received");
  assert.equal(workerEvents.at(-1).correlationId, relayCorrelationId);
  assert.equal(workerEvents.at(-1).status, 200);
  assert.equal(workerEvents.at(-1).relayAuthAccepted, true);
  assert.equal(workerEvents.at(-1).relayStage, null);
  assert.equal(response.headers.get(relayAuthHeader), null);
  assert.match(workerEvents.at(-1).timestamp, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(Object.keys(workerEvents.at(-1)).sort(), [
    "correlationId",
    "event",
    "relayAuthAccepted",
    "relayStage",
    "status",
    "timestamp",
  ]);
});

test("Node parser header overflow is marked without claiming relay authentication", async () => {
  const parserEvents = [];
  const parserServer = createCimdService({
    secret,
    logParserError: (event) => parserEvents.push(event),
  });
  await new Promise((resolve) => parserServer.listen(0, "127.0.0.1", resolve));
  const address = parserServer.address();
  assert.ok(address && typeof address !== "string");

  try {
    const response = await sendOversizedHeader(address.port);
    assert.match(response, /^HTTP\/1\.1 431\b/);
    assert.match(response, /\r\nx-cimd-relay-stage: node-parser\r\n/i);
    assert.doesNotMatch(response, /\r\nx-cimd-relay-auth:/i);
    assert.deepEqual(parserEvents, [{
      event: "cimd_relay_parser_error",
      code: "HPE_HEADER_OVERFLOW",
    }]);
  } finally {
    const closed = new Promise((resolve, reject) =>
      parserServer.close((error) => error ? reject(error) : resolve()),
    );
    parserServer.closeAllConnections();
    await closed;
  }
});

test("the Worker logs a false relay-auth marker and strips it before returning", async () => {
  const workerEvents = [];
  const transport = createCimdRelayTransport({
    endpoint,
    secret,
    fetcher: async () => new Response("denied", {
      status: 401,
      headers: { [relayAuthHeader]: "not-accepted" },
    }),
    log: (event) => workerEvents.push(event),
  });

  const response = await transport(chatGptMetadata);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get(relayAuthHeader), null);
  assert.equal(workerEvents.at(-1).relayAuthAccepted, false);
  assert.deepEqual(Object.keys(workerEvents.at(-1)).sort(), [
    "correlationId",
    "event",
    "relayAuthAccepted",
    "relayStage",
    "status",
    "timestamp",
  ]);
  assert.equal(workerEvents.at(-1).relayStage, null);
});

test("the Worker logs only the recognized parser stage and strips diagnostic headers", async () => {
  const workerEvents = [];
  const responses = [
    new Response("", {
      status: 431,
      headers: { "x-cimd-relay-stage": "node-parser" },
    }),
    new Response("", {
      status: 431,
      headers: { "x-cimd-relay-stage": "unrecognized-stage" },
    }),
  ];
  const transport = createCimdRelayTransport({
    endpoint,
    secret,
    fetcher: async () => responses.shift(),
    log: (event) => workerEvents.push(event),
  });

  const recognized = await transport(chatGptMetadata);
  assert.equal(recognized.status, 431);
  assert.equal(recognized.headers.get("x-cimd-relay-stage"), null);
  assert.equal(recognized.headers.get(relayAuthHeader), null);
  assert.equal(workerEvents.at(-1).relayAuthAccepted, false);
  assert.equal(workerEvents.at(-1).relayStage, "node-parser");

  const unrecognized = await transport(chatGptMetadata);
  assert.equal(unrecognized.status, 431);
  assert.equal(unrecognized.headers.get("x-cimd-relay-stage"), null);
  assert.equal(workerEvents.at(-1).relayAuthAccepted, false);
  assert.equal(workerEvents.at(-1).relayStage, null);
});

test("missing, expired, replayed, and tampered signatures are rejected", async () => {
  const eventCount = acceptedEvents.length;
  const missing = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get(relayAuthHeader), null);

  const expired = await buildSignedRequest({ timestamp: String(Date.now() - 60_000) });
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get(relayAuthHeader), null);
  assert.equal(acceptedEvents.length, eventCount);
  const invalidSignature = await buildSignedRequest({ signatureOverride: "0".repeat(64) });
  assert.equal(invalidSignature.status, 401);
  assert.equal(invalidSignature.headers.get(relayAuthHeader), null);
  assert.equal(acceptedEvents.length, eventCount);

  const nonce = randomUUID();
  const first = await buildSignedRequest({ nonce });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get(relayAuthHeader), "accepted");
  const afterFirstAccepted = acceptedEvents.length;
  const replay = await buildSignedRequest({ nonce });
  assert.equal(replay.status, 401);
  assert.equal(replay.headers.get(relayAuthHeader), null);
  assert.equal(acceptedEvents.length, afterFirstAccepted);
  const changedCorrelation = await buildSignedRequest({
    correlationHeaderId: randomUUID(),
  });
  assert.equal(changedCorrelation.status, 401);
  assert.equal(changedCorrelation.headers.get(relayAuthHeader), null);
  assert.equal(acceptedEvents.length, afterFirstAccepted);

  const body = Buffer.from(JSON.stringify({
    url: chatGptMetadata,
    method: "GET",
    headers: {},
  }));
  const signedBody = Buffer.from("{}");
  const tamperedSignature = signRequest(secret, {
    timestamp: String(Date.now()),
    nonce: randomUUID(),
    correlationId: randomUUID(),
    method: "POST",
    path: "/v1/fetch",
    body: signedBody,
  });
  const tampered = await buildSignedRequest({
    bodyOverride: body,
    signatureOverride: tamperedSignature,
  });
  assert.equal(tampered.status, 401);
  assert.equal(tampered.headers.get(relayAuthHeader), null);
  assert.equal(acceptedEvents.length, afterFirstAccepted);
  assert.equal(acceptedEvents.length, eventCount + 1);
});

test("authenticated upstream 431 responses retain the marker and strip upstream spoofing", async () => {
  const previousFetchResource = fetchResource;
  try {
    for (const upstreamMarker of ["spoofed", "accepted"]) {
      fetchResource = async () => new Response("upstream response body", {
        status: 431,
        headers: {
          [relayAuthHeader]: upstreamMarker,
          "content-type": "text/plain",
        },
      });

      const response = await buildSignedRequest();
      assert.equal(response.status, 431);
      assert.equal(response.headers.get(relayAuthHeader), "accepted");
      assert.equal(await response.text(), "upstream response body");
    }
  } finally {
    fetchResource = previousFetchResource;
  }
});

test("authenticated relay-generated errors retain the marker", async () => {
  const malformedPayload = Buffer.from(JSON.stringify({
    url: "https://attacker.example/private",
    method: "GET",
    headers: {},
  }));
  const response = await buildSignedRequest({ bodyOverride: malformedPayload });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get(relayAuthHeader), "accepted");
  assert.equal(await response.text(), "Metadata resource is outside the approved URL policy");
});

test("signed callers still cannot use the service as an arbitrary fetch proxy", async () => {
  calls.length = 0;
  const blocked = await buildSignedRequest({
    url: "https://attacker.example/anything",
  });
  assert.equal(blocked.status, 403);
  assert.equal(calls.length, 0);

  const wrongPath = await fetch(`${endpoint}?target=https://chatgpt.com/oauth/client.json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(wrongPath.status, 404);

  const transport = createCimdRelayTransport({ endpoint, secret, log: () => {} });
  await assert.rejects(
    transport("https://chatgpt.com.attacker.example/oauth/client.json"),
    /approved URL policy/,
  );
});

test("304, HEAD, and redirects preserve status semantics without following redirects", async () => {
  let upstreamCount = 0;
  fetchResource = async (_url, init) => {
    upstreamCount += 1;
    if (init.method === "HEAD") {
      return new Response(null, { status: 200, headers: { etag: '"client-v2"' } });
    }
    if (init.headers.get("if-none-match")) {
      return new Response(null, { status: 304, headers: { etag: '"client-v1"' } });
    }
    return new Response(null, {
      status: 302,
      statusText: "Found",
      headers: { location: "https://attacker.example/next" },
    });
  };

  const notModified = await buildSignedRequest({
    headers: { "if-none-match": '"client-v1"' },
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("etag"), '"client-v1"');
  assert.equal(await notModified.text(), "");

  const head = await buildSignedRequest({ method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("etag"), '"client-v2"');
  assert.equal(await head.text(), "");

  const callCount = upstreamCount;
  const redirect = await buildSignedRequest();
  assert.equal(redirect.status, 302);
  assert.equal(redirect.statusText, "Found");
  assert.equal(redirect.headers.get("location"), "https://attacker.example/next");
  assert.equal(upstreamCount, callCount + 1);
});

test("upstream errors and responses above the package limit fail closed", async () => {
  fetchResource = async () => {
    throw new Error("private diagnostic detail");
  };
  const failed = await buildSignedRequest();
  assert.equal(failed.status, 502);
  const failureMessage = await failed.text();
  assert.equal(failureMessage, "Metadata fetch failed");
  assert.doesNotMatch(failureMessage, /private diagnostic detail/);

  fetchResource = async () => new Response("x".repeat(5 * 1024 + 1));
  const oversized = await buildSignedRequest();
  assert.equal(oversized.status, 502);
  assert.equal(await oversized.text(), "Metadata response too large");
});

test("the relay rejects oversized request bodies before fetching", async () => {
  const body = Buffer.from(JSON.stringify({
    url: chatGptMetadata,
    method: "GET",
    headers: {},
    extra: "x".repeat(17 * 1024),
  }));
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(response.status, 413);
  assert.equal(calls.length, 0);
});

test("the relay propagates caller cancellation and enforces its own timeout", async () => {
  let upstreamSignal;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  fetchResource = (_url, init) => {
    upstreamSignal = init.signal;
    markStarted();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  };

  const controller = new AbortController();
  const transport = createCimdRelayTransport({ endpoint, secret, log: () => {} });
  const pending = transport(chatGptMetadata, { signal: controller.signal });
  await started;
  controller.abort(new Error("caller cancelled"));
  await assert.rejects(pending);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(upstreamSignal?.aborted);

  const timeoutServer = createServer(createCimdServiceHandler({
    secret,
    timeoutMs: 25,
    logAccepted: () => {},
    fetchResource: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  }));
  await new Promise((resolve) => timeoutServer.listen(0, "127.0.0.1", resolve));
  try {
    const workerEvents = [];
    const timeoutTransport = createCimdRelayTransport({
      endpoint: `http://127.0.0.1:${timeoutServer.address().port}/v1/fetch`,
      secret,
      log: (event) => workerEvents.push(event),
    });
    const timedOut = await timeoutTransport(chatGptMetadata);
    assert.equal(timedOut.status, 504);
    assert.equal(workerEvents.at(-1).relayAuthAccepted, true);
    assert.equal(timedOut.headers.get("x-cimd-relay-auth"), null);
    assert.equal(await timedOut.text(), "CIMD transport timed out or was cancelled");
  } finally {
    const closed = new Promise((resolve, reject) =>
      timeoutServer.close((error) => error ? reject(error) : resolve()),
    );
    timeoutServer.closeAllConnections();
    await closed;
  }
});

test("the relay adapter rejects non-loopback relay endpoints and placeholder secrets", () => {
  assert.throws(
    () => createCimdRelayTransport({
      endpoint: "http://192.0.2.1:8788/v1/fetch",
      secret,
    }),
    TypeError,
  );
  assert.throws(
    () => createCimdServiceHandler({ secret: "replace-with-a-fresh-32-byte-base64url-secret" }),
    /fresh relay-specific secret/,
  );
});
