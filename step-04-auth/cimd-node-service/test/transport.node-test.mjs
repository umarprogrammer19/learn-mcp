import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createCimdRelayTransport } from "../dist/worker-client.js";
import {
  createCimdService,
  createCimdServiceHandler,
  measureParserHeaderBlock,
  resolveRuntimeConfig,
} from "../dist/server.js";
import { signRequest } from "../dist/protocol.js";
import { selectRequestHeaders, validateTarget } from "../dist/policy.js";

const secret = randomBytes(32).toString("base64url");
const nonceSecret = randomBytes(32).toString("base64url");
const nonceEndpoint = "https://worker.example.workers.dev/internal/production/relay-nonce";
const chatGptMetadata = "https://chatgpt.com/oauth/client.json";
const relayAuthHeader = "x-cimd-relay-auth";

function createTestNonceFetcher(expectedSecret = nonceSecret) {
  const seen = new Set();
  return async (_url, init) => {
    if (init.headers?.authorization !== `Bearer ${expectedSecret}`) {
      return Response.json({ error: "Unauthorized" }, { status: 403 });
    }
    const { nonce } = JSON.parse(init.body);
    if (seen.has(nonce)) {
      return Response.json({ reserved: false }, { status: 409 });
    }
    seen.add(nonce);
    return Response.json({ reserved: true }, { status: 201 });
  };
}

let server;
let endpoint;
let fetchResource;
let calls;
let acceptedEvents;

function sendRawRequest(port, requestBytes) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(port, "127.0.0.1");
    const chunks = [];
    socket.on("connect", () => {
      socket.end(requestBytes);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.on("error", reject);
  });
}

async function withParserServer(logParserError, requestBytes, serviceOptions = {}) {
  const parserServer = createCimdService({
    secret,
    nonceEndpoint,
    nonceSecret,
    nonceFetcher: createTestNonceFetcher(),
    logParserError,
    ...serviceOptions,
  });
  await new Promise((resolve) => parserServer.listen(0, "127.0.0.1", resolve));
  const address = parserServer.address();
  assert.ok(address && typeof address !== "string");

  try {
    return await sendRawRequest(address.port, requestBytes);
  } finally {
    const closed = new Promise((resolve, reject) =>
      parserServer.close((error) => error ? reject(error) : resolve()),
    );
    parserServer.closeAllConnections();
    await closed;
  }
}

test("relay startup logs only Node version and effective HTTP header limit", () => {
  const originalInfo = console.info;
  const startupLogs = [];
  console.info = (message) => startupLogs.push(message);
  try {
    createCimdService({
      secret,
      nonceEndpoint,
      nonceSecret,
      nonceFetcher: createTestNonceFetcher(),
    });
  } finally {
    console.info = originalInfo;
  }

  assert.equal(startupLogs.length, 1);
  assert.deepEqual(JSON.parse(startupLogs[0]), {
    event: "cimd_relay_http_config",
    nodeVersion: process.version,
    maxHeaderSize: 32 * 1024,
  });
});

test("relay configures a 32 KiB header-size limit and one sentinel above its 32-header cap", () => {
  const configuredServer = createCimdService({
    secret,
    nonceEndpoint,
    nonceSecret,
    nonceFetcher: createTestNonceFetcher(),
  });
  assert.equal(configuredServer.maxHeadersCount, 33);
});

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

function buildRawSignedRequest(headerCount) {
  const body = Buffer.from(JSON.stringify({
    url: chatGptMetadata,
    method: "GET",
    headers: {},
  }));
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const correlationId = randomUUID();
  const signature = signRequest(secret, {
    timestamp,
    nonce,
    correlationId,
    method: "POST",
    path: "/v1/fetch",
    body,
  });
  const fields = [
    "Host: localhost",
    "Content-Type: application/json",
    `Content-Length: ${body.byteLength}`,
    `X-Cimd-Timestamp: ${timestamp}`,
    `X-Cimd-Nonce: ${nonce}`,
    `X-Cimd-Signature: ${signature}`,
    `X-Cimd-Correlation-Id: ${correlationId}`,
  ];
  while (fields.length < headerCount) {
    fields.push(`X-Pad-${fields.length}: bounded`);
  }
  const requestHeaders = [
    "POST /v1/fetch HTTP/1.1",
    ...fields,
    "",
    "",
  ].join("\r\n");
  return {
    correlationId,
    request: Buffer.concat([Buffer.from(requestHeaders), body]),
    requestHeaderBytes: Buffer.byteLength(requestHeaders),
  };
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
    nonceEndpoint,
    nonceSecret,
    nonceFetcher: createTestNonceFetcher(),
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

test("Node parser accepts 32 headers and reaches the authenticated handler", async () => {
  const accepted = [];
  const { correlationId, request, requestHeaderBytes } =
    buildRawSignedRequest(32);
  assert.ok(requestHeaderBytes < 32 * 1024);

  const response = await withParserServer(
    () => assert.fail("below-limit request must not trigger parser error"),
    request,
    {
      logAccepted: (event) => accepted.push(event),
      fetchResource: async () => new Response("ok", { status: 200 }),
    },
  );
  assert.match(response, /^HTTP\/1\.1 200\b/);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].event, "cimd_relay_request_accepted");
  assert.equal(accepted[0].correlationId, correlationId);
});

test("relay rejects more than 32 headers with the safe count-limit diagnostic", async () => {
  const { request, requestHeaderBytes } = buildRawSignedRequest(33);
  assert.ok(requestHeaderBytes < 32 * 1024);

  const response = await withParserServer(
    () => {},
    request,
    {
      logAccepted: () => assert.fail("over-limit request must not reach authentication"),
      fetchResource: async () => assert.fail("over-limit request must not fetch"),
    },
  );
  assert.match(response, /^HTTP\/1\.1 431\b/);
  assert.match(response, /\r\nx-cimd-relay-stage: node-header-count\r\n/i);
  assert.doesNotMatch(response, /\r\nx-cimd-relay-auth:/i);
});

test("Node parser measures a single oversized field without logging its contents", async () => {
  const parserEvents = [];
  const sensitiveValue = "private-header-value-".repeat(2_000);
  const response = await withParserServer(
    (event) => parserEvents.push(event),
    `POST /v1/fetch HTTP/1.1\r\nHost: localhost\r\nX-Pad: ${sensitiveValue}\r\n\r\nBODY-MUST-NOT-BE-MEASURED`,
  );
  assert.match(response, /^HTTP\/1\.1 431\b/);
  assert.match(response, /\r\nx-cimd-relay-stage: node-parser\r\n/i);
  assert.doesNotMatch(response, /\r\nx-cimd-relay-auth:/i);
  assert.equal(parserEvents.length, 1);
  assert.deepEqual(Object.keys(parserEvents[0]).sort(), [
    "code",
    "event",
    "largestHeaderFieldLineBytes",
    "measurementCompleteness",
    "observedHeaderBytes",
    "observedHeaderFieldCount",
  ]);
  assert.equal(parserEvents[0].event, "cimd_relay_parser_error");
  assert.equal(parserEvents[0].code, "HPE_HEADER_OVERFLOW");
  assert.ok(parserEvents[0].observedHeaderBytes > 0);
  assert.ok(parserEvents[0].observedHeaderBytes <= 64 * 1024);
  assert.equal(parserEvents[0].observedHeaderFieldCount, 2);
  assert.ok(["complete", "partial_lower_bound"].includes(
    parserEvents[0].measurementCompleteness,
  ));
  if (parserEvents[0].measurementCompleteness === "complete") {
    assert.equal(
      parserEvents[0].largestHeaderFieldLineBytes,
      Buffer.byteLength(`X-Pad: ${sensitiveValue}`),
    );
    assert.equal(
      parserEvents[0].observedHeaderBytes,
      Buffer.byteLength(`Host: localhost\r\nX-Pad: ${sensitiveValue}\r\n`),
    );
  } else {
    assert.ok(parserEvents[0].observedHeaderBytes > 31 * 1024);
    assert.ok(parserEvents[0].largestHeaderFieldLineBytes > 31 * 1024);
  }
  const safeLog = JSON.stringify(parserEvents[0]);
  assert.doesNotMatch(safeLog, /private-header-value|X-Pad|v1\/fetch|BODY-MUST-NOT-BE-MEASURED/);
  assert.doesNotMatch(safeLog, new RegExp(sensitiveValue.slice(0, 40)));
});

test("Node parser measures aggregate size across multiple bounded fields", async () => {
  const parserEvents = [];
  const fields = Array.from({ length: 18 }, (_, index) =>
    `X-Field-${index}: ${"v".repeat(1_900)}`,
  );
  const response = await withParserServer(
    (event) => parserEvents.push(event),
    `POST /v1/fetch HTTP/1.1\r\nHost: localhost\r\n${fields.join("\r\n")}\r\n\r\n`,
  );

  assert.match(response, /^HTTP\/1\.1 431\b/);
  assert.equal(parserEvents.length, 1);
  assert.ok(["complete", "partial_lower_bound"].includes(
    parserEvents[0].measurementCompleteness,
  ));
  if (parserEvents[0].measurementCompleteness === "complete") {
    assert.equal(parserEvents[0].observedHeaderBytes, Buffer.byteLength(
      `Host: localhost\r\n${fields.join("\r\n")}\r\n`,
    ));
    assert.equal(parserEvents[0].observedHeaderFieldCount, fields.length + 1);
    assert.equal(
      parserEvents[0].largestHeaderFieldLineBytes,
      Math.max(...fields.map((field) => Buffer.byteLength(field))),
    );
  } else {
    assert.ok(parserEvents[0].observedHeaderBytes > 31 * 1024);
    assert.ok(parserEvents[0].observedHeaderFieldCount > 10);
    assert.ok(parserEvents[0].largestHeaderFieldLineBytes < 2_000);
  }
  assert.doesNotMatch(JSON.stringify(parserEvents[0]), /X-Field|v{20}/);
});

test("partial and malformed parser packets report lower-bound measurements", () => {
  const partial = measureParserHeaderBlock(Buffer.from(
    "POST /private-resource HTTP/1.1\r\nX-Trace: visible-prefix",
  ));
  assert.deepEqual(partial, {
    observedHeaderBytes: Buffer.byteLength("X-Trace: visible-prefix"),
    observedHeaderFieldCount: 1,
    largestHeaderFieldLineBytes: Buffer.byteLength("X-Trace: visible-prefix"),
    measurementCompleteness: "partial_lower_bound",
  });

  const malformed = measureParserHeaderBlock(Buffer.from(
    "POST /private-resource HTTP/1.1\r\nMalformed Field\r\n\r\n",
  ));
  assert.equal(malformed.observedHeaderFieldCount, 1);
  assert.equal(malformed.largestHeaderFieldLineBytes, Buffer.byteLength("Malformed Field"));
  assert.equal(malformed.measurementCompleteness, "partial_lower_bound");
});

test("header measurements stop at the header terminator and exclude body bytes", () => {
  const packet = Buffer.from(
    "POST /private-resource HTTP/1.1\r\nX-Key: abc\r\nCookie: secret-cookie\r\n\r\nBODY-SECRET",
  );
  const measurements = measureParserHeaderBlock(packet);
  assert.deepEqual(measurements, {
    observedHeaderBytes: Buffer.byteLength("X-Key: abc\r\nCookie: secret-cookie\r\n"),
    observedHeaderFieldCount: 2,
    largestHeaderFieldLineBytes: Buffer.byteLength("Cookie: secret-cookie"),
    measurementCompleteness: "complete",
  });
  assert.equal(JSON.stringify(measurements).includes("BODY-SECRET"), false);
  assert.equal(JSON.stringify(measurements).includes("secret-cookie"), false);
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

test("the Worker logs only recognized fixed relay stages and strips diagnostic headers", async () => {
  const workerEvents = [];
  const responses = [
    new Response("", {
      status: 431,
      headers: { "x-cimd-relay-stage": "node-parser" },
    }),
    new Response("", {
      status: 431,
      headers: { "x-cimd-relay-stage": "node-header-count" },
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

  const headerCountExceeded = await transport(chatGptMetadata);
  assert.equal(headerCountExceeded.status, 431);
  assert.equal(headerCountExceeded.headers.get("x-cimd-relay-stage"), null);
  assert.equal(workerEvents.at(-1).relayAuthAccepted, false);
  assert.equal(workerEvents.at(-1).relayStage, "node-header-count");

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
    nonceEndpoint,
    nonceSecret,
    nonceFetcher: createTestNonceFetcher(),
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
    () => createCimdServiceHandler({
      secret: "replace-with-a-fresh-32-byte-base64url-secret",
      nonceEndpoint,
      nonceSecret,
    }),
    /fresh relay-specific HMAC secret/,
  );
  assert.throws(
    () => createCimdServiceHandler({ secret }),
    /At least one relay environment route/,
  );
  assert.throws(
    () => resolveRuntimeConfig({ CIMD_RELAY_HMAC_SECRET: secret }),
    /Production relay route requires/,
  );
});

test("relay rejects concurrent duplicate nonces and executes upstream fetch only once", async () => {
  fetchResource = async (url, init) => {
    calls.push({ url: url.href, init });
    return new Response('{"client_name":"test"}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const beforeCalls = calls.length;
  const nonce = randomUUID();
  const responses = await Promise.all(
    Array.from({ length: 4 }, () => buildSignedRequest({ nonce })),
  );
  const statuses = responses.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 401, 401, 401]);
  assert.equal(calls.length - beforeCalls, 1);
});

test("relay verifies HMAC before calling the D1 nonce endpoint", async () => {
  let nonceCalls = 0;
  let upstreamCalls = 0;
  const gatedServer = createServer(createCimdServiceHandler({
    secret,
    nonceEndpoint,
    nonceSecret,
    nonceFetcher: async () => {
      nonceCalls += 1;
      return Response.json({ reserved: true }, { status: 201 });
    },
    fetchResource: async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    },
    logAccepted: () => {},
  }));
  await new Promise((resolve) => gatedServer.listen(0, "127.0.0.1", resolve));
  try {
    const body = Buffer.from(JSON.stringify({ url: chatGptMetadata, method: "GET", headers: {} }));
    const res = await fetch(`http://127.0.0.1:${gatedServer.address().port}/v1/fetch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cimd-timestamp": String(Date.now()),
        "x-cimd-nonce": randomUUID(),
        "x-cimd-correlation-id": randomUUID(),
        "x-cimd-signature": "0".repeat(64),
      },
      body,
    });
    assert.equal(res.status, 401);
    assert.equal(nonceCalls, 0);
    assert.equal(upstreamCalls, 0);
  } finally {
    const closed = new Promise((resolve, reject) =>
      gatedServer.close((error) => error ? reject(error) : resolve()),
    );
    gatedServer.closeAllConnections();
    await closed;
  }
});

test("relay fails closed with 503 and no in-memory fallback when D1 nonce store fails", async () => {
  for (const mode of ["http-500", "network-error"]) {
    let upstreamCalls = 0;
    const failingServer = createServer(createCimdServiceHandler({
      secret,
      nonceEndpoint,
      nonceSecret,
      nonceFetcher: async () => {
        if (mode === "network-error") throw new Error("D1 unreachable");
        return Response.json({ error: "D1 down" }, { status: 500 });
      },
      fetchResource: async () => {
        upstreamCalls += 1;
        return new Response("{}", { status: 200 });
      },
      logAccepted: () => {},
    }));
    await new Promise((resolve) => failingServer.listen(0, "127.0.0.1", resolve));
    try {
      const workerEvents = [];
      const transport = createCimdRelayTransport({
        endpoint: `http://127.0.0.1:${failingServer.address().port}/v1/fetch`,
        secret,
        log: (event) => workerEvents.push(event),
      });
      const res = await transport(chatGptMetadata);
      assert.equal(res.status, 503);
      assert.equal(res.headers.get(relayAuthHeader), null);
      assert.equal(workerEvents.at(-1).relayAuthAccepted, false);
      assert.equal(upstreamCalls, 0);
    } finally {
      const closed = new Promise((resolve, reject) =>
        failingServer.close((error) => error ? reject(error) : resolve()),
      );
      failingServer.closeAllConnections();
      await closed;
    }
  }
});

test("relay strictly separates production and non-production HMAC and nonce-store routes", async () => {
  const nonprodSecret = randomBytes(32).toString("base64url");
  const nonprodNonceSecret = randomBytes(32).toString("base64url");
  const nonprodNonceEndpoint = "https://worker-nonprod.example.workers.dev/internal/nonproduction/relay-nonce";
  const seenRoutes = [];

  const dualServer = createServer(createCimdServiceHandler({
    routes: [
      {
        path: "/v1/fetch",
        hmacSecret: secret,
        nonceEndpoint,
        nonceSecret,
        nonceFetcher: async (url, init) => {
          seenRoutes.push(url.pathname);
          return createTestNonceFetcher(nonceSecret)(url, init);
        },
      },
      {
        path: "/v1/nonproduction/fetch",
        hmacSecret: nonprodSecret,
        nonceEndpoint: nonprodNonceEndpoint,
        nonceSecret: nonprodNonceSecret,
        nonceFetcher: async (url, init) => {
          seenRoutes.push(url.pathname);
          return createTestNonceFetcher(nonprodNonceSecret)(url, init);
        },
      },
    ],
    fetchResource: async () => Response.json({ client_name: "ok" }),
    logAccepted: () => {},
  }));
  await new Promise((resolve) => dualServer.listen(0, "127.0.0.1", resolve));
  try {
    const port = dualServer.address().port;
    const crossEnv = createCimdRelayTransport({
      endpoint: `http://127.0.0.1:${port}/v1/fetch`,
      secret: nonprodSecret,
      log: () => {},
    });
    const rejected = await crossEnv(chatGptMetadata);
    assert.equal(rejected.status, 401);
    assert.deepEqual(seenRoutes, []);

    const prodTransport = createCimdRelayTransport({
      endpoint: `http://127.0.0.1:${port}/v1/fetch`,
      secret,
      log: () => {},
    });
    const nonprodTransport = createCimdRelayTransport({
      endpoint: `http://127.0.0.1:${port}/v1/nonproduction/fetch`,
      secret: nonprodSecret,
      log: () => {},
    });
    assert.equal((await prodTransport(chatGptMetadata)).status, 200);
    assert.equal((await nonprodTransport(chatGptMetadata)).status, 200);
    assert.deepEqual(seenRoutes, [
      "/internal/production/relay-nonce",
      "/internal/nonproduction/relay-nonce",
    ]);
  } finally {
    const closed = new Promise((resolve, reject) =>
      dualServer.close((error) => error ? reject(error) : resolve()),
    );
    dualServer.closeAllConnections();
    await closed;
  }
});

test("relay isolates step-scoped routes, enforces per-step HMAC and nonce endpoints, and rejects unknown steps", async () => {
  const step05Secret = randomBytes(32).toString("base64url");
  const step05NonceSecret = randomBytes(32).toString("base64url");
  const step05NonceEndpoint = "https://learn-mcp-step-05.uf-firstmcp.workers.dev/internal/production/relay-nonce";
  const seenRoutes = [];

  const stepServer = createServer(createCimdServiceHandler({
    routes: [
      {
        path: "/v1/fetch",
        hmacSecret: secret,
        nonceEndpoint,
        nonceSecret,
        nonceFetcher: async (url, init) => {
          seenRoutes.push(`step-04:${url.pathname}`);
          return createTestNonceFetcher(nonceSecret)(url, init);
        },
      },
      {
        path: "/v1/step-05/fetch",
        hmacSecret: step05Secret,
        nonceEndpoint: step05NonceEndpoint,
        nonceSecret: step05NonceSecret,
        nonceFetcher: async (url, init) => {
          seenRoutes.push(`step-05:${url.pathname}`);
          return createTestNonceFetcher(step05NonceSecret)(url, init);
        },
      },
    ],
    fetchResource: async () => Response.json({ client_name: "ok" }),
    logAccepted: () => {},
  }));
  await new Promise((resolve) => stepServer.listen(0, "127.0.0.1", resolve));

  try {
    const port = stepServer.address().port;
    const sendSignedStepRequest = (path, signingSecret) => {
      const body = Buffer.from(JSON.stringify({
        url: chatGptMetadata,
        method: "GET",
        headers: {},
      }));
      const timestamp = String(Date.now());
      const nonce = randomUUID();
      const correlationId = randomUUID();
      const signature = signRequest(signingSecret, {
        timestamp,
        nonce,
        correlationId,
        method: "POST",
        path,
        body,
      });
      return fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cimd-timestamp": timestamp,
          "x-cimd-nonce": nonce,
          "x-cimd-signature": signature,
          "x-cimd-correlation-id": correlationId,
        },
        body,
        redirect: "manual",
      });
    };

    // Cross-step HMAC must fail closed with 401 before touching any nonce store.
    assert.equal((await sendSignedStepRequest("/v1/step-05/fetch", secret)).status, 401);
    assert.equal((await sendSignedStepRequest("/v1/fetch", step05Secret)).status, 401);
    assert.deepEqual(seenRoutes, []);

    // Unconfigured and out-of-range step routes must return 404.
    assert.equal((await sendSignedStepRequest("/v1/step-06/fetch", step05Secret)).status, 404);
    assert.equal((await sendSignedStepRequest("/v1/step-99/fetch", step05Secret)).status, 404);
    assert.deepEqual(seenRoutes, []);

    // Valid Step 05 and Step 04 requests each use only their own isolated nonce store.
    assert.equal((await sendSignedStepRequest("/v1/step-05/fetch", step05Secret)).status, 200);
    assert.equal((await sendSignedStepRequest("/v1/fetch", secret)).status, 200);
    assert.deepEqual(seenRoutes, [
      "step-05:/internal/production/relay-nonce",
      "step-04:/internal/production/relay-nonce",
    ]);
  } finally {
    const closed = new Promise((resolve, reject) =>
      stepServer.close((error) => error ? reject(error) : resolve()),
    );
    stepServer.closeAllConnections();
    await closed;
  }
});
