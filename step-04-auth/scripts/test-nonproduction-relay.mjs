import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { validateOAuthRedirectEnvelope } from "./oauth-redirect-envelope.mjs";

const workerUrl = process.env.STEP04_NONPRODUCTION_WORKER_URL;
assert.ok(workerUrl, "Set STEP04_NONPRODUCTION_WORKER_URL to the deployed isolated Worker URL.");

const origin = new URL(workerUrl);
assert.equal(origin.protocol, "https:", "The non-production Worker URL must use HTTPS.");
assert.equal(origin.pathname, "/", "Provide the Worker origin, not a path.");
assert.equal(origin.search, "", "The Worker URL must not include a query.");
assert.equal(origin.hash, "", "The Worker URL must not include a fragment.");

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const resource = new URL("/mcp", origin).href;
const authorizationUrl = new URL("/api/auth/oauth2/authorize", origin);
authorizationUrl.search = new URLSearchParams({
  response_type: "code",
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  scope: "openid",
  state: randomUUID(),
  code_challenge: challenge,
  code_challenge_method: "S256",
  resource,
}).toString();

const response = await fetch(authorizationUrl, {
  headers: { Accept: "application/json" },
  redirect: "manual",
  signal: AbortSignal.timeout(15_000),
});

const redirectPath = await validateOAuthRedirectEnvelope(response, origin.origin);
console.log(`OAuth redirect envelope validated (HTTP ${response.status}, ${redirectPath}).`);
