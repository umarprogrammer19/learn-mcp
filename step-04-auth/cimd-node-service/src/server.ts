import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { readLimitedBody, selectRequestHeaders, validateTarget } from "./policy.js";
import { verifyRequest } from "./protocol.js";

const FETCH_PATH = "/v1/fetch";
const AUTH_MARKER_HEADER = "x-cimd-relay-auth";
const AUTH_MARKER_VALUE = "accepted";
const PARSER_STAGE_HEADER = "x-cimd-relay-stage";
const PARSER_STAGE_VALUE = "node-parser";
const HEADER_COUNT_STAGE_VALUE = "node-header-count";
const MAX_HEADER_FIELDS = 32;
const MAX_PARSED_HEADER_FIELDS = MAX_HEADER_FIELDS + 1;
const LOGGABLE_PARSER_ERROR_CODES = new Set(["HPE_HEADER_OVERFLOW"]);
const PARSER_DIAGNOSTIC_SCAN_LIMIT = 64 * 1024;
const REQUEST_BODY_LIMIT = 16 * 1024;
const RESPONSE_BODY_LIMIT = 5 * 1024;
const CLOCK_SKEW_MS = 30_000;
const NONCE_LIMIT = 10_000;
const MAX_IN_FLIGHT = 64;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

class RequestTooLargeError extends Error {}

interface HandlerOptions {
  secret: string;
  fetchResource?: typeof fetchClientMetadataResource;
  timeoutMs?: number;
  now?: () => number;
  logAccepted?: (event: RelayAcceptedEvent) => void;
  logParserError?: (event: RelayParserErrorEvent) => void;
}

export interface RelayAcceptedEvent {
  event: "cimd_relay_request_accepted";
  timestamp: string;
  correlationId: string;
}

export interface RelayParserErrorEvent {
  event: "cimd_relay_parser_error";
  code: "HPE_HEADER_OVERFLOW";
  observedHeaderBytes: number;
  observedHeaderFieldCount: number;
  largestHeaderFieldLineBytes: number;
  measurementCompleteness: "complete" | "partial_lower_bound";
}

export interface ParserHeaderMeasurements {
  observedHeaderBytes: number;
  observedHeaderFieldCount: number;
  largestHeaderFieldLineBytes: number;
  measurementCompleteness: "complete" | "partial_lower_bound";
}

export function measureParserHeaderBlock(rawPacket: Buffer): ParserHeaderMeasurements {
  const scanEnd = Math.min(rawPacket.byteLength, PARSER_DIAGNOSTIC_SCAN_LIMIT);
  let observedHeaderBytes = 0;
  let observedHeaderFieldCount = 0;
  let largestHeaderFieldLineBytes = 0;
  let malformed = rawPacket.byteLength > scanEnd;

  const requestLineEnd = rawPacket.indexOf("\r\n", 0, "latin1");
  if (requestLineEnd < 0 || requestLineEnd + 2 > scanEnd) {
    return {
      observedHeaderBytes,
      observedHeaderFieldCount,
      largestHeaderFieldLineBytes,
      measurementCompleteness: "partial_lower_bound",
    };
  }
  if (rawPacket.indexOf(0x0d, 0) < requestLineEnd) malformed = true;

  let lineStart = requestLineEnd + 2;
  let terminatorFound = false;
  while (lineStart < scanEnd) {
    const lineFeed = rawPacket.indexOf(0x0a, lineStart);
    if (lineFeed < 0 || lineFeed >= scanEnd) {
      const partialLineBytes = scanEnd - lineStart;
      if (partialLineBytes > 0) {
        observedHeaderBytes = Math.min(
          PARSER_DIAGNOSTIC_SCAN_LIMIT,
          observedHeaderBytes + partialLineBytes,
        );
        observedHeaderFieldCount += 1;
        largestHeaderFieldLineBytes = Math.max(largestHeaderFieldLineBytes, partialLineBytes);
      }
      malformed = true;
      break;
    }

    const hasCrlf = lineFeed > lineStart && rawPacket[lineFeed - 1] === 0x0d;
    const lineEnd = hasCrlf ? lineFeed - 1 : lineFeed;
    const lineBytes = lineEnd - lineStart;
    if (lineBytes === 0 && hasCrlf) {
      terminatorFound = true;
      break;
    }

    const hasEmbeddedCarriageReturn = rawPacket.indexOf(0x0d, lineStart) < lineEnd;
    const hasFieldSeparator = rawPacket.indexOf(0x3a, lineStart) > lineStart;
    if (!hasCrlf || hasEmbeddedCarriageReturn || !hasFieldSeparator) malformed = true;

    observedHeaderBytes = Math.min(
      PARSER_DIAGNOSTIC_SCAN_LIMIT,
      observedHeaderBytes + lineBytes + (hasCrlf ? 2 : 1),
    );
    observedHeaderFieldCount += 1;
    largestHeaderFieldLineBytes = Math.max(largestHeaderFieldLineBytes, lineBytes);
    lineStart = lineFeed + 1;
    if (!hasCrlf) break;
  }

  return {
    observedHeaderBytes,
    observedHeaderFieldCount,
    largestHeaderFieldLineBytes,
    measurementCompleteness:
      terminatorFound && !malformed ? "complete" : "partial_lower_bound",
  };
}

function send(response: ServerResponse, status: number, message = ""): void {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(message)),
    "content-type": "text/plain; charset=utf-8",
  };
  if (response.getHeader(AUTH_MARKER_HEADER) === AUTH_MARKER_VALUE) {
    headers[AUTH_MARKER_HEADER] = AUTH_MARKER_VALUE;
  }
  response.writeHead(status, headers);
  response.end(message);
}

function forwardableHeaders(headers: Headers): Record<string, string> {
  const connectionHeaders = (headers.get("connection") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const blocked = new Set([
    ...HOP_BY_HOP_HEADERS,
    AUTH_MARKER_HEADER,
    PARSER_STAGE_HEADER,
    ...connectionHeaders,
  ]);
  return Object.fromEntries(
    [...headers].filter(([name]) => !blocked.has(name.toLowerCase())),
  );
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > REQUEST_BODY_LIMIT) {
      request.resume();
      throw new RequestTooLargeError();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

function parsePayload(body: Buffer): {
  url: URL;
  method: "GET" | "HEAD";
  headers: Headers;
} {
  const payload: unknown = JSON.parse(body.toString("utf8"));
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    throw new TypeError("Invalid request shape");
  }
  const record = payload as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !["url", "method", "headers"].includes(key)) ||
    (record.method !== "GET" && record.method !== "HEAD")
  ) {
    throw new TypeError("Invalid request shape");
  }
  const url = validateTarget(record.url, record.method);
  return {
    url,
    method: record.method,
    headers: selectRequestHeaders(record.headers),
  };
}

function validSecret(secret: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(secret) &&
    secret.length <= 4096 &&
    secret !== "replace-with-a-fresh-32-byte-base64url-secret";
}

export function createCimdServiceHandler(options: HandlerOptions) {
  if (!validSecret(options.secret)) {
    throw new Error("A fresh relay-specific secret of at least 32 random bytes is required");
  }

  const fetchResource = options.fetchResource ?? fetchClientMetadataResource;
  const timeoutMs = options.timeoutMs ?? 4_500;
  const now = options.now ?? Date.now;
  const logAccepted = options.logAccepted ?? ((event: RelayAcceptedEvent) => {
    console.info(JSON.stringify(event));
  });
  const usedNonces = new Map<string, number>();
  let inFlight = 0;

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.rawHeaders.length / 2 > MAX_HEADER_FIELDS) {
      response.writeHead(431, {
        connection: "close",
        [PARSER_STAGE_HEADER]: HEADER_COUNT_STAGE_VALUE,
      }).end();
      return;
    }

    if (request.method === "GET" && request.url === "/health") {
      send(response, 200, "ok");
      return;
    }
    if (request.method !== "POST" || request.url !== FETCH_PATH) {
      send(response, 404, "Not found");
      return;
    }
    if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      send(response, 415, "Unsupported media type");
      return;
    }

    const contentLength = request.headers["content-length"];
    if (contentLength !== undefined) {
      const declaredLength = Number(contentLength);
      if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
        send(response, 400, "Invalid content length");
        return;
      }
      if (declaredLength > REQUEST_BODY_LIMIT) {
        request.resume();
        send(response, 413, "Request too large");
        return;
      }
    }

    let body: Buffer;
    try {
      body = await readRequestBody(request);
    } catch (error) {
      if (error instanceof RequestTooLargeError) {
        send(response, 413, "Request too large");
      } else {
        send(response, 400, "Invalid request body");
      }
      return;
    }

    const timestampHeader = request.headers["x-cimd-timestamp"];
    const nonceHeader = request.headers["x-cimd-nonce"];
    const signatureHeader = request.headers["x-cimd-signature"];
    const correlationIdHeader = request.headers["x-cimd-correlation-id"];
    const timestamp = typeof timestampHeader === "string" ? timestampHeader : "";
    const nonce = typeof nonceHeader === "string" ? nonceHeader : "";
    const signature = typeof signatureHeader === "string" ? signatureHeader : "";
    const correlationId =
      typeof correlationIdHeader === "string" ? correlationIdHeader : "";
    const parsedTimestamp = Number(timestamp);
    const currentTime = now();

    if (
      !/^\d{13}$/.test(timestamp) ||
      !Number.isSafeInteger(parsedTimestamp) ||
      Math.abs(currentTime - parsedTimestamp) > CLOCK_SKEW_MS ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(nonce) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(correlationId) ||
      !verifyRequest(options.secret, {
        timestamp,
        nonce,
        correlationId,
        method: request.method,
        path: FETCH_PATH,
        body,
      }, signature)
    ) {
      send(response, 401, "Unauthorized");
      return;
    }

    for (const [usedNonce, expiresAt] of usedNonces) {
      if (expiresAt <= currentTime) usedNonces.delete(usedNonce);
    }
    if (usedNonces.has(nonce)) {
      send(response, 401, "Unauthorized");
      return;
    }
    if (usedNonces.size >= NONCE_LIMIT || inFlight >= MAX_IN_FLIGHT) {
      send(response, 429, "Relay capacity exceeded");
      return;
    }
    usedNonces.set(nonce, Math.max(currentTime, parsedTimestamp + CLOCK_SKEW_MS));
    inFlight += 1;
    response.setHeader(AUTH_MARKER_HEADER, AUTH_MARKER_VALUE);
    logAccepted({
      event: "cimd_relay_request_accepted",
      timestamp: new Date(currentTime).toISOString(),
      correlationId,
    });

    let target: ReturnType<typeof parsePayload>;
    try {
      target = parsePayload(body);
    } catch {
      send(response, 403, "Metadata resource is outside the approved URL policy");
      inFlight -= 1;
      return;
    }

    const controller = new AbortController();
    const abortUpstream = () => controller.abort(new Error("Relay caller disconnected"));
    request.once("aborted", abortUpstream);
    request.socket.once("close", abortUpstream);
    response.once("close", () => {
      if (!response.writableEnded) abortUpstream();
    });
    const timeout = setTimeout(
      () => controller.abort(new Error("CIMD transport timed out")),
      timeoutMs,
    );

    try {
      const upstream = await fetchResource(target.url, {
        method: target.method,
        headers: target.headers,
        redirect: "manual",
        signal: controller.signal,
      });
      const bodyForbidden =
        target.method === "HEAD" ||
        upstream.status === 204 ||
        upstream.status === 205 ||
        upstream.status === 304;
      const responseBody = bodyForbidden
        ? Buffer.alloc(0)
        : await readLimitedBody(upstream.body, RESPONSE_BODY_LIMIT);

      const responseHeaders = forwardableHeaders(upstream.headers);
      responseHeaders[AUTH_MARKER_HEADER] = AUTH_MARKER_VALUE;
      response.writeHead(upstream.status, upstream.statusText, responseHeaders);
      response.end(responseBody);
    } catch (error) {
      if (response.headersSent) {
        response.end();
      } else if (controller.signal.aborted && !request.aborted) {
        send(response, 504, "CIMD transport timed out or was cancelled");
      } else if (error instanceof RangeError) {
        send(response, 502, "Metadata response too large");
      } else {
        send(response, 502, "Metadata fetch failed");
      }
    } finally {
      clearTimeout(timeout);
      request.removeListener("aborted", abortUpstream);
      request.socket.removeListener("close", abortUpstream);
      inFlight -= 1;
    }
  };
}

export function createCimdService(options: HandlerOptions): Server {
  const serviceHandler = createCimdServiceHandler(options);
  const server = createServer(
    { maxHeaderSize: 32 * 1024 },
    serviceHandler,
  );
  console.info(JSON.stringify({
    event: "cimd_relay_http_config",
    nodeVersion: process.version,
    maxHeaderSize: 32 * 1024,
  }));
  const logParserError = options.logParserError ?? ((event: RelayParserErrorEvent) => {
    console.warn(JSON.stringify(event));
  });
  server.on("clientError", (error, socket) => {
    const errorCode = "code" in error && typeof error.code === "string"
      ? error.code
      : null;
    const code = errorCode !== null && /^HPE_[A-Z_]+$/.test(errorCode)
      ? errorCode
      : null;
    if (code === null) {
      socket.destroy();
      return;
    }
    if (socket.destroyed || !socket.writable || socket.writableEnded) return;

    if (LOGGABLE_PARSER_ERROR_CODES.has(code)) {
      const rawPacket =
        "rawPacket" in error && Buffer.isBuffer(error.rawPacket)
          ? error.rawPacket
          : Buffer.alloc(0);
      logParserError({
        event: "cimd_relay_parser_error",
        code: "HPE_HEADER_OVERFLOW",
        ...measureParserHeaderBlock(rawPacket),
      });
    }

    const status = code === "HPE_HEADER_OVERFLOW" ? 431 : 400;
    const reason = status === 431 ? "Request Header Fields Too Large" : "Bad Request";
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\n` +
      "Connection: close\r\n" +
      "Content-Length: 0\r\n" +
      `${PARSER_STAGE_HEADER}: ${PARSER_STAGE_VALUE}\r\n\r\n`,
    );
  });
  server.headersTimeout = 2_000;
  server.requestTimeout = 7_000;
  server.keepAliveTimeout = 5_000;
  // Keep one sentinel field so the handler can reject counts above 32 explicitly.
  server.maxHeadersCount = MAX_PARSED_HEADER_FIELDS;
  return server;
}

export async function startCimdService(
  options: HandlerOptions & { port?: number; host?: string },
): Promise<Server> {
  const server = createCimdService(options);
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1" && host !== "0.0.0.0") {
    throw new Error("The relay must bind to loopback or the configured public interface");
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port === undefined ? 8788 : options.port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}

export function resolveRuntimeConfig(env: {
  CIMD_RELAY_HMAC_SECRET?: string;
  CIMD_RELAY_HOST?: string;
  PORT?: string;
}): { secret: string; host: string; port: number } {
  const secret = env.CIMD_RELAY_HMAC_SECRET ?? "";
  const host = env.CIMD_RELAY_HOST ?? "127.0.0.1";
  const rawPort = env.PORT ?? "8788";
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be a valid TCP port");
  }
  if (host !== "127.0.0.1" && host !== "::1" && host !== "0.0.0.0") {
    throw new Error("CIMD_RELAY_HOST must be loopback or 0.0.0.0");
  }

  return { secret, host, port };
}

async function main(): Promise<void> {
  const config = resolveRuntimeConfig(process.env);
  const server = await startCimdService(config);
  const address = server.address();
  if (address && typeof address !== "string") {
    console.log(`CIMD transport listening on ${address.address}:${address.port}`);
  }
  const shutdown = () => server.close((error) => {
    if (error) {
      console.error("CIMD transport shutdown failed");
      process.exitCode = 1;
    }
  });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "CIMD transport startup failed");
    process.exitCode = 1;
  });
}
