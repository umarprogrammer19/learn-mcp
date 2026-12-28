import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { createPasswordKdfClient } from "../src/password-kdf";

const VALID_SECRET = "E".repeat(43);
const VALID_URL = "https://step-04-cimd-node-relay.onrender.com/v1/step-14/kdf";
const SAMPLE_HASH = `${"a".repeat(32)}:${"b".repeat(128)}`;

function createKdfEnv(overrides: Partial<Record<string, unknown>> = {}): Cloudflare.Env {
  const localEnv = Object.create(env) as Cloudflare.Env;
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(localEnv, key, { value, configurable: true });
  }
  return localEnv;
}

async function verifySignedRequest(
  request: Request,
  secret: string,
  expectedPath: string,
): Promise<boolean> {
  const ts = request.headers.get("x-cimd-timestamp") ?? "";
  const nonce = request.headers.get("x-cimd-nonce") ?? "";
  const corr = request.headers.get("x-cimd-correlation-id") ?? "";
  const sig = request.headers.get("x-cimd-signature") ?? "";
  if (!/^\d{13}$/.test(ts) || !nonce || !corr || !/^[a-f0-9]{64}$/.test(sig)) {
    return false;
  }
  const url = new URL(request.url);
  if (url.pathname !== expectedPath) return false;
  const body = await request.clone().arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", body);
  const bodyHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = `${ts}\n${nonce}\n${corr}\nPOST\n${expectedPath}\n${bodyHash}`;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const sigBytes = new Uint8Array(sig.match(/.{2}/g)!.map((h) => Number.parseInt(h, 16)));
  return crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(canonical));
}

describe("Worker password KDF client", () => {
  it("signs hash and verify requests with unambiguous canonical HMAC headers", async () => {
    const client = createPasswordKdfClient({
      baseUrl: VALID_URL,
      secret: VALID_SECRET,
      fetcher: async (input, init) => {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        const ok = await verifySignedRequest(req, VALID_SECRET, path);
        expect(ok).toBe(true);
        if (path.endsWith("/hash")) {
          return Response.json({ hash: SAMPLE_HASH });
        }
        return Response.json({ valid: true });
      },
    });

    const hash = await client.hash("StrongPassword123!");
    expect(hash).toBe(SAMPLE_HASH);
    expect(await client.verify({ password: "StrongPassword123!", hash })).toBe(true);

    // Step 18 staging KDF route is also accepted
    const stagingClient = createPasswordKdfClient({
      baseUrl: "https://step-04-cimd-node-relay.onrender.com/v1/step-18-staging/kdf",
      secret: VALID_SECRET,
      fetcher: async (input, init) => {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        expect(path).toBe("/v1/step-18-staging/kdf/hash");
        expect(await verifySignedRequest(req, VALID_SECRET, path)).toBe(true);
        return Response.json({ hash: SAMPLE_HASH });
      },
    });
    expect(await stagingClient.hash("StrongPassword123!")).toBe(SAMPLE_HASH);
  });

  it("rejects invalid endpoint URLs, placeholder secrets, malformed hashes, and non-200 responses", async () => {
    expect(() =>
      createPasswordKdfClient({
        baseUrl: "http://evil.example/v1/step-14/kdf",
        secret: VALID_SECRET,
      }),
    ).toThrow();

    let called = false;
    const client = createPasswordKdfClient({
      baseUrl: VALID_URL,
      secret: VALID_SECRET,
      fetcher: async () => {
        called = true;
        return new Response("Unauthorized", { status: 401 });
      },
    });

    expect(await client.verify({ password: "pw", hash: "malformed-hash" })).toBe(false);
    expect(called).toBe(false);

    await expect(client.hash("StrongPassword123!")).rejects.toThrow(/status 401/);
  });

  it("wires Better Auth emailAndPassword to the KDF helper, preserves unknown-email timing work, and rate-limits sign-in", async () => {
    const calls: string[] = [];
    const testEnv = createKdfEnv({
      BETTER_AUTH_URL: "http://localhost",
      BETTER_AUTH_SECRET: "F".repeat(43),
      PASSWORD_KDF_URL: VALID_URL,
      PASSWORD_KDF_HMAC_SECRET: VALID_SECRET,
    });
    const auth = createAuth(testEnv, {
      passwordKdfFetcher: async (input, init) => {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        calls.push(path);
        return Response.json({ hash: SAMPLE_HASH });
      },
    });

    const res = await auth.handler(
      new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
        },
        body: JSON.stringify({
          email: "unknown-user@example.com",
          password: "SomePassword123!",
        }),
      }),
    );
    expect(res.status).toBe(401);
    expect(calls).toContain("/v1/step-14/kdf/hash");

    // Exhaust Better Auth /sign-in/email rate limit (max 10 per 60s)
    let rateLimited = false;
    for (let i = 0; i < 12; i += 1) {
      const attempt = await auth.handler(
        new Request("http://localhost/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost",
            "cf-connecting-ip": "203.0.113.99",
          },
          body: JSON.stringify({
            email: "unknown-user@example.com",
            password: "SomePassword123!",
          }),
        }),
      );
      if (attempt.status === 429) {
        rateLimited = true;
        break;
      }
    }
    expect(rateLimited).toBe(true);
  });

  it("executes Worker-side KDF signing/parsing well under the 10 ms Cloudflare Free CPU limit in workerd", async () => {
    const client = createPasswordKdfClient({
      baseUrl: VALID_URL,
      secret: VALID_SECRET,
      fetcher: async (input) => {
        const path = new URL(String(input)).pathname;
        return Response.json(path.endsWith("/hash") ? { hash: SAMPLE_HASH } : { valid: true });
      },
    });

    // Warm up key import once, then measure repeated hash + verify Worker compute time
    await client.hash("Warmup123456!");
    const timingsMs: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      await client.verify({ password: "TestPassword123!", hash: SAMPLE_HASH });
      const t1 = performance.now();
      timingsMs.push(t1 - t0);
    }
    const maxMs = Math.max(...timingsMs);
    const avgMs = timingsMs.reduce((a, b) => a + b, 0) / timingsMs.length;
    console.log(`workerd KDF offload Worker CPU/compute ms (20 runs): avg=${avgMs.toFixed(2)}, max=${maxMs.toFixed(2)}`);
    expect(avgMs).toBeLessThan(5);
    expect(maxMs).toBeLessThan(10);
  });
});
