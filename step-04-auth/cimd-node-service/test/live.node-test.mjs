import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createCimdRelayTransport } from "../dist/worker-client.js";
import { startCimdService } from "../dist/server.js";

const secret = randomBytes(32).toString("base64url");
const liveResources = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://chatgpt.com/oauth/client.json",
  "https://chatgpt.com/oauth/jwks.json",
];

let server;
let transport;

before(async () => {
  server = await startCimdService({ secret, port: 0 });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  transport = createCimdRelayTransport({
    endpoint: `http://127.0.0.1:${address.port}/v1/fetch`,
    secret,
  });
});

after(async () => {
  if (server) {
    const closed = new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
    server.closeAllConnections();
    await closed;
  }
});

test("the signed local relay retrieves live Claude metadata, ChatGPT metadata, and ChatGPT JWKS", async () => {
  for (const url of liveResources) {
    const response = await transport(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200, url);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
    const body = await response.text();
    assert.ok(Buffer.byteLength(body) > 0, url);
    if (url.endsWith("/client.json") || url.includes("client-metadata")) {
      const metadata = JSON.parse(body);
      assert.equal(metadata.client_id, url);
    } else {
      const jwks = JSON.parse(body);
      assert.ok(Array.isArray(jwks.keys));
    }
  }
});
