const KDF_HASH_PATTERN = /^[0-9a-f]{32}:[0-9a-f]{128}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PLACEHOLDER_SECRET = "replace-with-a-fresh-32-byte-base64url-secret";
const KDF_ENDPOINT_PATTERN = /^\/v1\/step-((0[5-9]|1\d|2[0-2])|18-staging)\/kdf$/;
const DEFAULT_KDF_TIMEOUT_MS = 5_000;

export interface PasswordKdfClient {
  hash(password: string): Promise<string>;
  verify(data: { password: string; hash: string }): Promise<boolean>;
}

export interface PasswordKdfClientOptions {
  baseUrl: string;
  secret: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validateKdfBaseUrl(value: string): URL {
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
    !KDF_ENDPOINT_PATTERN.test(url.pathname)
  ) {
    throw new TypeError("Invalid password KDF endpoint URL.");
  }
  return url;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  if (!SECRET_PATTERN.test(secret) || secret === PLACEHOLDER_SECRET) {
    throw new TypeError("A fresh KDF HMAC secret of at least 32 random bytes is required.");
  }
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(new TextEncoder().encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export function createPasswordKdfClient(options: PasswordKdfClientOptions): PasswordKdfClient {
  const baseUrl = validateKdfBaseUrl(options.baseUrl);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_KDF_TIMEOUT_MS;
  let keyPromise: Promise<CryptoKey> | undefined;

  async function postSigned(subpath: "/hash" | "/verify", payload: Record<string, string>): Promise<unknown> {
    keyPromise ??= importHmacKey(options.secret);
    const key = await keyPromise;

    const targetUrl = new URL(`${baseUrl.origin}${baseUrl.pathname}${subpath}`);
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const bodyBuffer = toArrayBuffer(body);
    const digest = await crypto.subtle.digest("SHA-256", bodyBuffer);

    const timestamp = String(Date.now());
    const nonce = crypto.randomUUID();
    const correlationId = crypto.randomUUID();
    const canonical = `${timestamp}\n${nonce}\n${correlationId}\nPOST\n${targetUrl.pathname}\n${toHex(new Uint8Array(digest))}`;
    const signature = await crypto.subtle.sign(
      "HMAC",
      key,
      toArrayBuffer(new TextEncoder().encode(canonical)),
    );

    const response = await fetcher(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cimd-timestamp": timestamp,
        "x-cimd-nonce": nonce,
        "x-cimd-correlation-id": correlationId,
        "x-cimd-signature": toHex(new Uint8Array(signature)),
      },
      body: bodyBuffer,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`Password KDF service failed with status ${response.status}`);
    }
    return response.json();
  }

  return {
    async hash(password: string): Promise<string> {
      const result = await postSigned("/hash", { password });
      if (
        result === null ||
        typeof result !== "object" ||
        !("hash" in result) ||
        typeof result.hash !== "string" ||
        !KDF_HASH_PATTERN.test(result.hash)
      ) {
        throw new Error("Password KDF service returned an invalid hash payload.");
      }
      return result.hash;
    },

    async verify(data: { password: string; hash: string }): Promise<boolean> {
      if (typeof data.hash !== "string" || !KDF_HASH_PATTERN.test(data.hash)) {
        return false;
      }
      const result = await postSigned("/verify", {
        password: data.password,
        hash: data.hash,
      });
      if (
        result === null ||
        typeof result !== "object" ||
        !("valid" in result) ||
        typeof result.valid !== "boolean"
      ) {
        throw new Error("Password KDF service returned an invalid verify payload.");
      }
      return result.valid;
    },
  };
}
