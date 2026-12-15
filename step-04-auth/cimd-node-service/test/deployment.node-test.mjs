import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { resolveRuntimeConfig, startCimdService } from "../dist/server.js";

const serviceDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(serviceDirectory, "..", "..");

test("Render Blueprint selects the isolated relay and its public listener settings", (t) => {
  const blueprintPath = resolve(repositoryRoot, "render.yaml");
  if (!existsSync(blueprintPath)) {
    t.skip("render.yaml is not present in the current worktree");
    return;
  }
  const blueprint = readFileSync(blueprintPath, "utf8");
  const packageJson = JSON.parse(readFileSync(resolve(serviceDirectory, "package.json"), "utf8"));

  assert.match(blueprint, /^    name: step-04-cimd-node-relay$/m);
  assert.match(blueprint, /^    plan: free$/m);
  assert.match(blueprint, /^    rootDir: step-04-auth\/cimd-node-service$/m);
  assert.match(blueprint, /^    buildCommand: npm ci && npm run build$/m);
  assert.match(blueprint, /^    startCommand: npm start$/m);
  assert.match(blueprint, /^    healthCheckPath: \/health$/m);
  assert.match(blueprint, /^      - key: CIMD_RELAY_HOST\n        value: 0\.0\.0\.0$/m);
  assert.match(blueprint, /^      - key: CIMD_RELAY_HMAC_SECRET\n        sync: false$/m);
  assert.doesNotMatch(blueprint, /^[ \t]*- key: PORT$/m);
  assert.equal(packageJson.scripts.build, "tsc -p tsconfig.json");
  assert.equal(packageJson.scripts.start, "node dist/server.js");
  assert.equal(packageJson.scripts["start:local"], "node --env-file=.env dist/server.js");
});

test("non-production Worker config uses the Render relay and distinct test bindings", () => {
  const nonproductionSource = readFileSync(
    resolve(repositoryRoot, "step-04-auth/wrangler.nonproduction.jsonc"),
    "utf8",
  ).replace(/^\s*\/\/.*$/gm, "");
  const nonproduction = JSON.parse(nonproductionSource);
  const production = JSON.parse(readFileSync(
    resolve(repositoryRoot, "step-04-auth/wrangler.jsonc"),
    "utf8",
  ));
  const local = JSON.parse(readFileSync(
    resolve(repositoryRoot, "step-04-auth/wrangler.dev.jsonc"),
    "utf8",
  ));
  const testPackage = JSON.parse(readFileSync(
    resolve(repositoryRoot, "step-04-auth/package.json"),
    "utf8",
  ));

  assert.equal(nonproduction.name, "learn-mcp-step-04-cimd-test");
  assert.notEqual(nonproduction.name, production.name);
  assert.equal(nonproduction.vars.ENVIRONMENT, "development");
  assert.equal(
    nonproduction.vars.CIMD_RELAY_URL,
    "https://step-04-cimd-node-relay.onrender.com/v1/nonproduction/fetch",
  );
  assert.equal(
    production.vars.CIMD_RELAY_URL,
    "https://step-04-cimd-node-relay.onrender.com/v1/fetch",
  );
  assert.equal(
    nonproduction.d1_databases.find(({ binding }) => binding === "DB").database_id,
    "90098e25-9dc5-42fa-b211-dc51986fcbc7",
  );
  assert.equal(
    nonproduction.d1_databases.find(({ binding }) => binding === "DB_SCHEMA_TMP").database_id,
    "88f37ba4-96ee-4f32-91b7-9d72c6abf4d6",
  );
  assert.equal(nonproduction.kv_namespaces[0].id, "dff38174c1b84fc287e0e72fe11bf66d");
  assert.ok(nonproduction.d1_databases.every(({ database_id }) =>
    !production.d1_databases.some(({ database_id: productionId }) => database_id === productionId) &&
    !local.d1_databases.some(({ database_id: localId }) => database_id === localId),
  ));
  assert.ok(nonproduction.kv_namespaces.every(({ id }) =>
    !production.kv_namespaces.some(({ id: productionId }) => id === productionId) &&
    !local.kv_namespaces.some(({ id: localId }) => id === localId),
  ));
  assert.equal(Object.hasOwn(nonproduction.vars, "CIMD_RELAY_HMAC_SECRET"), false);
  assert.equal(testPackage.scripts["deploy:nonproduction"], "wrangler deploy --config wrangler.nonproduction.jsonc");
  assert.equal(testPackage.scripts["test:relay:nonproduction"], "node scripts/test-nonproduction-relay.mjs");
});

test("runtime uses Render PORT and keeps loopback as the local default", () => {
  const secret = randomBytes(32).toString("base64url");
  const nonceSecret = randomBytes(32).toString("base64url");
  const nonceEndpoint = "https://learn-mcp-step-04.uf-firstmcp.workers.dev/internal/production/relay-nonce";
  assert.deepEqual(
    resolveRuntimeConfig({
      CIMD_RELAY_HMAC_SECRET: secret,
      CIMD_RELAY_NONCE_URL: nonceEndpoint,
      CIMD_RELAY_NONCE_SECRET: nonceSecret,
    }),
    {
      routes: [{
        path: "/v1/fetch",
        hmacSecret: secret,
        nonceEndpoint,
        nonceSecret,
      }],
      host: "127.0.0.1",
      port: 8788,
    },
  );
  assert.deepEqual(
    resolveRuntimeConfig({
      CIMD_RELAY_HMAC_SECRET: secret,
      CIMD_RELAY_NONCE_URL: nonceEndpoint,
      CIMD_RELAY_NONCE_SECRET: nonceSecret,
      CIMD_RELAY_HOST: "0.0.0.0",
      PORT: "10000",
    }),
    {
      routes: [{
        path: "/v1/fetch",
        hmacSecret: secret,
        nonceEndpoint,
        nonceSecret,
      }],
      host: "0.0.0.0",
      port: 10000,
    },
  );
  assert.throws(() => resolveRuntimeConfig({ PORT: "0" }), /PORT must be a valid TCP port/);
  assert.throws(
    () => resolveRuntimeConfig({ CIMD_RELAY_HOST: "192.0.2.1" }),
    /CIMD_RELAY_HOST must be loopback or 0.0.0.0/,
  );
});

test("public listener serves only a minimal health response", async () => {
  const secret = randomBytes(32).toString("base64url");
  const nonceSecret = randomBytes(32).toString("base64url");
  const server = await startCimdService({
    secret,
    nonceEndpoint: "https://learn-mcp-step-04.uf-firstmcp.workers.dev/internal/production/relay-nonce",
    nonceSecret,
    host: "0.0.0.0",
    port: 0,
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(body, "ok");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(body, /secret|internal|version/i);
  } finally {
    const closed = new Promise((resolveClose, reject) => {
      server.close((error) => error ? reject(error) : resolveClose());
    });
    server.closeAllConnections();
    await closed;
  }
});

test("resolveRuntimeConfig configures independent step-scoped routes and rejects partial step env vars", () => {
  const step04Secret = randomBytes(32).toString("base64url");
  const step04NonceSecret = randomBytes(32).toString("base64url");
  const step04NonceEndpoint = "https://learn-mcp-step-04.uf-firstmcp.workers.dev/internal/production/relay-nonce";
  const step05Secret = randomBytes(32).toString("base64url");
  const step05NonceSecret = randomBytes(32).toString("base64url");
  const step05NonceEndpoint = "https://learn-mcp-step-05.uf-firstmcp.workers.dev/internal/production/relay-nonce";

  const combined = resolveRuntimeConfig({
    CIMD_RELAY_HMAC_SECRET: step04Secret,
    CIMD_RELAY_NONCE_URL: step04NonceEndpoint,
    CIMD_RELAY_NONCE_SECRET: step04NonceSecret,
    CIMD_RELAY_HMAC_SECRET_STEP_05: step05Secret,
    CIMD_RELAY_NONCE_URL_STEP_05: step05NonceEndpoint,
    CIMD_RELAY_NONCE_SECRET_STEP_05: step05NonceSecret,
  });

  assert.deepEqual(combined.routes, [
    {
      path: "/v1/fetch",
      hmacSecret: step04Secret,
      nonceEndpoint: step04NonceEndpoint,
      nonceSecret: step04NonceSecret,
    },
    {
      path: "/v1/step-05/fetch",
      hmacSecret: step05Secret,
      nonceEndpoint: step05NonceEndpoint,
      nonceSecret: step05NonceSecret,
    },
  ]);

  assert.throws(
    () => resolveRuntimeConfig({
      CIMD_RELAY_HMAC_SECRET: step04Secret,
      CIMD_RELAY_NONCE_URL: step04NonceEndpoint,
      CIMD_RELAY_NONCE_SECRET: step04NonceSecret,
      CIMD_RELAY_HMAC_SECRET_STEP_05: step05Secret,
    }),
    /Step 05 relay route requires CIMD_RELAY_HMAC_SECRET_STEP_05, CIMD_RELAY_NONCE_URL_STEP_05, and CIMD_RELAY_NONCE_SECRET_STEP_05/,
  );
});
