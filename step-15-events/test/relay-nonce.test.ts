import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const PROD_NONCE_SECRET = "prod-nonce-store-secret-32-bytes-0123456789";
const NONPROD_NONCE_SECRET = "dev-nonce-store-secret-32-bytes-0123456789a";

type WorkerFetchRequest = Parameters<typeof worker.fetch>[0];

function makeEnv(overrides: Record<string, unknown> = {}): Cloudflare.Env {
  return {
    ...env,
    ENVIRONMENT: "development",
    RELAY_NONCE_STORE_SECRET: NONPROD_NONCE_SECRET,
    ...overrides,
  } as unknown as Cloudflare.Env;
}

function nonceRequest(
  path: string,
  body: unknown,
  secret: string | null = NONPROD_NONCE_SECRET,
  method = "POST",
): WorkerFetchRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (secret !== null) {
    headers.authorization = `Bearer ${secret}`;
  }
  return new Request(`https://example.workers.dev${path}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }) as unknown as WorkerFetchRequest;
}

describe("D1 relay nonce endpoint", () => {
  it("enforces environment-specific nonce endpoints", async () => {
    const prodEnv = makeEnv({
      ENVIRONMENT: "production",
      RELAY_NONCE_STORE_SECRET: PROD_NONCE_SECRET,
    });
    const nonprodEnv = makeEnv({
      ENVIRONMENT: "development",
      RELAY_NONCE_STORE_SECRET: NONPROD_NONCE_SECRET,
    });

    const prodOnNonprodPath = await worker.fetch(
      nonceRequest(
        "/internal/nonproduction/relay-nonce",
        { nonce: crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
        PROD_NONCE_SECRET,
      ),
      prodEnv,
      {} as ExecutionContext,
    );
    expect(prodOnNonprodPath.status).toBe(404);

    const nonprodOnProdPath = await worker.fetch(
      nonceRequest(
        "/internal/production/relay-nonce",
        { nonce: crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
        NONPROD_NONCE_SECRET,
      ),
      nonprodEnv,
      {} as ExecutionContext,
    );
    expect(nonprodOnProdPath.status).toBe(404);

    const prodValid = await worker.fetch(
      nonceRequest(
        "/internal/production/relay-nonce",
        { nonce: crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
        PROD_NONCE_SECRET,
      ),
      prodEnv,
      {} as ExecutionContext,
    );
    expect(prodValid.status).toBe(201);
  });

  it("rejects missing, invalid, or placeholder authentication before touching D1", async () => {
    let dbTouched = false;
    const spyDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch" || prop === "prepare") {
          dbTouched = true;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const testEnv = makeEnv({ DB: spyDb });

    for (const secret of [null, "wrong-secret", "replace-with-a-fresh-32-byte-base64url-secret"]) {
      const response = await worker.fetch(
        nonceRequest(
          "/internal/nonproduction/relay-nonce",
          { nonce: crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
          secret,
        ),
        testEnv,
        {} as ExecutionContext,
      );
      expect(response.status).toBe(403);
    }
    expect(dbTouched).toBe(false);
  });

  it("atomically reserves a nonce once and rejects concurrent duplicates", async () => {
    const nonce = crypto.randomUUID();
    const expiresAt = Date.now() + 30_000;
    const testEnv = makeEnv();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        worker.fetch(
          nonceRequest(
            "/internal/nonproduction/relay-nonce",
            { nonce, expiresAt },
            NONPROD_NONCE_SECRET,
          ),
          testEnv,
          {} as ExecutionContext,
        ),
      ),
    );

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);
  });

  it("rejects replay of an existing expired nonce and prunes expired rows on subsequent writes", async () => {
    const expiredNonce = crypto.randomUUID();
    const pastExpiresAt = Date.now() - 10_000;
    await env.DB.prepare(
      'INSERT INTO "relay_nonces" ("nonce", "expires_at") VALUES (?1, ?2)',
    )
      .bind(expiredNonce, pastExpiresAt)
      .run();

    const testEnv = makeEnv();
    const replayExpired = await worker.fetch(
      nonceRequest(
        "/internal/nonproduction/relay-nonce",
        { nonce: expiredNonce, expiresAt: Date.now() + 30_000 },
        NONPROD_NONCE_SECRET,
      ),
      testEnv,
      {} as ExecutionContext,
    );
    expect(replayExpired.status).toBe(409);

    const freshReservation = await worker.fetch(
      nonceRequest(
        "/internal/nonproduction/relay-nonce",
        { nonce: crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
        NONPROD_NONCE_SECRET,
      ),
      testEnv,
      {} as ExecutionContext,
    );
    expect(freshReservation.status).toBe(201);

    const row = await env.DB.prepare(
      'SELECT "nonce" FROM "relay_nonces" WHERE "nonce" = ?1',
    )
      .bind(expiredNonce)
      .first();
    expect(row).toBeNull();
  });

  it("fails closed with 503 when D1 throws an error", async () => {
    const failingDb = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async () => {
        throw new Error("D1 write quota exceeded");
      },
    } as unknown as D1Database;

    const response = await worker.fetch(
      nonceRequest(
        "/internal/nonproduction/relay-nonce",
        { nonce: crypto.randomUUID(), expiresAt: Date.now() + 30_000 },
        NONPROD_NONCE_SECRET,
      ),
      makeEnv({ DB: failingDb }),
      {} as ExecutionContext,
    );
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe("Nonce reservation unavailable");
  });
});
