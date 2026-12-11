import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { resolveRuntimeConfig, startCimdService } from "../dist/server.js";

const serviceDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(serviceDirectory, "..", "..");

test("Render Blueprint selects the isolated relay and its public listener settings", () => {
  const blueprint = readFileSync(resolve(repositoryRoot, "render.yaml"), "utf8");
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

test("runtime uses Render PORT and keeps loopback as the local default", () => {
  const secret = randomBytes(32).toString("base64url");
  assert.deepEqual(
    resolveRuntimeConfig({ CIMD_RELAY_HMAC_SECRET: secret }),
    { secret, host: "127.0.0.1", port: 8788 },
  );
  assert.deepEqual(
    resolveRuntimeConfig({
      CIMD_RELAY_HMAC_SECRET: secret,
      CIMD_RELAY_HOST: "0.0.0.0",
      PORT: "10000",
    }),
    { secret, host: "0.0.0.0", port: 10000 },
  );
  assert.throws(() => resolveRuntimeConfig({ PORT: "0" }), /PORT must be a valid TCP port/);
  assert.throws(
    () => resolveRuntimeConfig({ CIMD_RELAY_HOST: "192.0.2.1" }),
    /CIMD_RELAY_HOST must be loopback or 0.0.0.0/,
  );
});

test("public listener serves only a minimal health response", async () => {
  const secret = randomBytes(32).toString("base64url");
  const server = await startCimdService({
    secret,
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
