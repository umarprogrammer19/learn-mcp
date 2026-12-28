import type { CimdOptions } from "@better-auth/cimd";
import { emitStructuredLog } from "./observability";

const ALLOWED_RELAY_PATHS = new Set([
  "/v1/fetch",
  "/v1/nonproduction/fetch",
  "/v1/step-07/fetch",
  "/v1/step-08/fetch",
  "/v1/step-09/fetch",
  "/v1/step-10/fetch",
  "/v1/step-11/fetch",
  "/v1/step-12/fetch",
  "/v1/step-13/fetch",
  "/v1/step-14/fetch",
  "/v1/step-15/fetch",
  "/v1/step-16/fetch",
  "/v1/step-17/fetch",
  "/v1/step-18/fetch",
  "/v1/step-18-staging/fetch",
]);
const MAX_SECRET_LENGTH = 4096;
const ALLOWED_HEADERS = new Set(["accept", "if-none-match", "if-modified-since"]);
const ALLOWED_RESOURCES = new Map<string, ReadonlySet<string>>([
  ["chatgpt.com", new Set(["/oauth/client.json", "/oauth/jwks.json"])],
  ["claude.ai", new Set(["/oauth/mcp-oauth-client-metadata"])],
]);

export interface CimdRelayOptions {
  endpoint: string;
  secret: string;
  fetcher?: typeof fetch;
  log?: (event: WorkerRelayResponseEvent) => void;
}

export interface WorkerRelayResponseEvent {
  event: "cimd_relay_response_received";
  timestamp: string;
  correlationId: string;
  status: number;
  relayAuthAccepted: boolean;
  relayStage: "node-parser" | "node-header-count" | null;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validateRelayEndpoint(value: string): URL {
  const url = new URL(value);
  const localHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]");
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !ALLOWED_RELAY_PATHS.has(url.pathname)
  ) {
    throw new TypeError("The CIMD relay endpoint must be HTTPS and end in /v1/fetch, /v1/nonproduction/fetch, or /v1/step-07/fetch");
  }
  return url;
}

function selectHeaders(headers: Headers): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (ALLOWED_HEADERS.has(name.toLowerCase())) selected[name.toLowerCase()] = value;
  }
  return selected;
}

function validateResource(value: string, method: string): void {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !ALLOWED_RESOURCES.get(url.hostname)?.has(url.pathname) ||
    (method !== "GET" && method !== "HEAD")
  ) {
    throw new TypeError("CIMD resource is outside the approved URL policy");
  }
}

async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(new TextEncoder().encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBuffer(new TextEncoder().encode(payload)),
  );
  return toHex(new Uint8Array(signature));
}

export function createCimdRelayTransport(
  options: CimdRelayOptions,
): CimdOptions["fetchClientMetadataResource"] {
  const endpoint = validateRelayEndpoint(options.endpoint);
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(options.secret) ||
    options.secret.length > MAX_SECRET_LENGTH ||
    options.secret === "replace-with-a-fresh-32-byte-base64url-secret"
  ) {
    throw new TypeError("A fresh relay-specific secret of at least 32 random bytes is required");
  }

  const fetcher = options.fetcher ?? fetch;
  const log = options.log ?? ((event: WorkerRelayResponseEvent) => {
    emitStructuredLog("info", "cimd.relay.response", {
      trace: { requestId: event.correlationId },
      attrs: {
        status: event.status,
        relayAuthAccepted: event.relayAuthAccepted,
        relayStage: event.relayStage,
      },
    });
  });
  return async (input, init) => {
    const resource = new Request(input, init);
    validateResource(resource.url, resource.method);

    const body = new TextEncoder().encode(JSON.stringify({
      url: resource.url,
      method: resource.method,
      headers: selectHeaders(resource.headers),
    }));
    const timestamp = String(Date.now());
    const nonce = crypto.randomUUID();
    const correlationId = crypto.randomUUID();
    const signature = await sign(
      options.secret,
      `${timestamp}\n${nonce}\n${correlationId}\nPOST\n${endpoint.pathname}\n${toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(body))))}`,
    );

    const response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cimd-timestamp": timestamp,
        "x-cimd-nonce": nonce,
        "x-cimd-signature": signature,
        "x-cimd-correlation-id": correlationId,
      },
      body: toArrayBuffer(body),
      redirect: "manual",
      signal: resource.signal,
    });
    const relayAuthAccepted =
      response.headers.get("x-cimd-relay-auth") === "accepted";
    const stage = response.headers.get("x-cimd-relay-stage");
    const relayStage =
      stage === "node-parser" || stage === "node-header-count"
        ? stage
        : null;
    log({
      event: "cimd_relay_response_received",
      timestamp: new Date().toISOString(),
      correlationId,
      status: response.status,
      relayAuthAccepted,
      relayStage,
    });
    const safeHeaders = new Headers(response.headers);
    safeHeaders.delete("x-cimd-relay-auth");
    safeHeaders.delete("x-cimd-relay-stage");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: safeHeaders,
    });
  };
}
