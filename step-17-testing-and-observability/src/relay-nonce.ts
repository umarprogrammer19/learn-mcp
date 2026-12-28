import { z } from "zod";

const PRODUCTION_NONCE_PATH = "/internal/production/relay-nonce";
const NONPRODUCTION_NONCE_PATH = "/internal/nonproduction/relay-nonce";
const PLACEHOLDER_SECRET = "replace-with-a-fresh-32-byte-base64url-secret";
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const NonceReservationSchema = z.object({
  nonce: z.string().regex(UUID_V4_PATTERN),
  expiresAt: z.number().int().positive(),
});

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export function getExpectedRelayNoncePath(environment: string): string {
  return environment === "production"
    ? PRODUCTION_NONCE_PATH
    : NONPRODUCTION_NONCE_PATH;
}

export function isRelayNoncePath(pathname: string): boolean {
  return (
    pathname === PRODUCTION_NONCE_PATH || pathname === NONPRODUCTION_NONCE_PATH
  );
}

async function constantTimeSecretEqual(
  supplied: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [suppliedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(suppliedDigest);
  const b = new Uint8Array(expectedDigest);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function isValidStoreSecret(secret: string | undefined): secret is string {
  return (
    typeof secret === "string" &&
    SECRET_PATTERN.test(secret) &&
    secret !== PLACEHOLDER_SECRET
  );
}

/**
 * Handles atomic, D1-backed one-time nonce reservation for the CIMD relay.
 *
 * Authentication is verified in constant time before parsing JSON or touching
 * D1 so unauthenticated callers cannot exhaust D1 write quotas.
 */
export async function handleRelayNonceReservation(
  request: Request,
  env: Cloudflare.Env,
): Promise<Response> {
  const url = new URL(request.url);
  const expectedPath = getExpectedRelayNoncePath(env.ENVIRONMENT);
  if (url.pathname !== expectedPath) {
    return new Response("Not Found", { status: 404, headers: NO_STORE_HEADERS });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: NO_STORE_HEADERS,
    });
  }

  const expectedSecret = env.RELAY_NONCE_STORE_SECRET;
  const suppliedSecret = request.headers
    .get("Authorization")
    ?.match(/^Bearer\s+(\S+)$/i)?.[1];

  if (
    !isValidStoreSecret(expectedSecret) ||
    !suppliedSecret ||
    !(await constantTimeSecretEqual(suppliedSecret, expectedSecret))
  ) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return Response.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const parsed = NonceReservationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid nonce reservation payload" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const nowMs = Date.now();
    // Atomic insert first (duplicate nonce returns 0 rows even if not yet pruned),
    // followed by bounded cleanup of expired rows in the same SQLite transaction.
    const [insertResult] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "relay_nonces" ("nonce", "expires_at")
         VALUES (?1, ?2)
         ON CONFLICT("nonce") DO NOTHING
         RETURNING "nonce"`,
      ).bind(parsed.data.nonce.toLowerCase(), parsed.data.expiresAt),
      env.DB.prepare(
        `DELETE FROM "relay_nonces"
         WHERE "nonce" IN (
           SELECT "nonce" FROM "relay_nonces"
           WHERE "expires_at" <= ?1
           LIMIT 100
         )`,
      ).bind(nowMs),
    ]);

    const reserved = (insertResult?.results?.length ?? 0) === 1;
    if (!reserved) {
      return Response.json(
        { reserved: false },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }

    return Response.json(
      { reserved: true },
      { status: 201, headers: NO_STORE_HEADERS },
    );
  } catch {
    return Response.json(
      { error: "Nonce reservation unavailable" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
