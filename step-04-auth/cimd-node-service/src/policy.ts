const ALLOWED_RESOURCES = new Map<string, ReadonlySet<string>>([
  ["chatgpt.com", new Set(["/oauth/client.json", "/oauth/jwks.json"])],
  ["claude.ai", new Set(["/oauth/mcp-oauth-client-metadata"])],
]);

const ALLOWED_HEADERS = new Set(["accept", "if-none-match", "if-modified-since"]);

export function validateTarget(value: unknown, method: unknown): URL {
  if (typeof value !== "string" || value.length > 2048) {
    throw new TypeError("Invalid metadata resource URL");
  }

  const url = new URL(value);
  const paths = ALLOWED_RESOURCES.get(url.hostname.toLowerCase());
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !paths?.has(url.pathname) ||
    (method !== "GET" && method !== "HEAD")
  ) {
    throw new TypeError("Metadata resource is outside the approved URL policy");
  }

  return url;
}

export function selectRequestHeaders(input: unknown): Headers {
  if (input === undefined) return new Headers();
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Invalid metadata request headers");
  }

  const result = new Headers();
  for (const [name, value] of Object.entries(input)) {
    const normalized = name.toLowerCase();
    if (
      !ALLOWED_HEADERS.has(normalized) ||
      typeof value !== "string" ||
      value.length > 2048 ||
      /[\r\n]/.test(value)
    ) {
      throw new TypeError("Unsupported metadata request header");
    }
    result.set(normalized, value);
  }
  return result;
}

export async function readLimitedBody(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Metadata response exceeds the configured limit");
        throw new RangeError("Metadata response exceeds the configured limit");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}
