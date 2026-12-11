import assert from "node:assert/strict";
import { test } from "node:test";
import { validateOAuthRedirectEnvelope } from "../scripts/oauth-redirect-envelope.mjs";

const workerOrigin = "https://learn-mcp-step-04-cimd-test.example.workers.dev";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

test("accepts the deployed root-relative login redirect envelope", async () => {
  const response = jsonResponse({
    redirect: true,
    url: "/login?state=opaque",
  });

  assert.equal(await validateOAuthRedirectEnvelope(response, workerOrigin), "/login");
});

test("accepts a same-origin consent redirect envelope", async () => {
  const response = jsonResponse({
    redirect: true,
    url: `${workerOrigin}/consent`,
  });

  assert.equal(await validateOAuthRedirectEnvelope(response, workerOrigin), "/consent");
});

test("reports non-200 status and content type without exposing response data", async () => {
  await assert.rejects(
    validateOAuthRedirectEnvelope(
      jsonResponse({
        error: "invalid_client",
        error_description: "private details and token value",
      }, 400),
      workerOrigin,
    ),
    (error) => {
      assert.equal(error.message, "OAuth authorization endpoint returned HTTP 400 (application/json); expected HTTP 200.");
      assert.equal(error.message.includes("private"), false);
      assert.equal(error.message.includes("token"), false);
      return true;
    },
  );
});

test("rejects a non-JSON response", async () => {
  await assert.rejects(
    validateOAuthRedirectEnvelope(new Response("not shown", { headers: { "content-type": "text/plain" } }), workerOrigin),
    /did not return JSON/,
  );
});

test("rejects malformed JSON without exposing its body", async () => {
  await assert.rejects(
    validateOAuthRedirectEnvelope(new Response("sensitive malformed payload", { headers: { "content-type": "application/json" } }), workerOrigin),
    (error) => {
      assert.match(error.message, /malformed JSON/);
      assert.equal(error.message.includes("sensitive"), false);
      return true;
    },
  );
});

test("rejects a missing or false redirect field", async () => {
  for (const payload of [
    { url: `${workerOrigin}/login` },
    { redirect: false, url: `${workerOrigin}/login` },
  ]) {
    await assert.rejects(
      validateOAuthRedirectEnvelope(jsonResponse(payload), workerOrigin),
      /invalid redirect envelope/,
    );
  }
});

test("rejects an external redirect origin", async () => {
  await assert.rejects(
    validateOAuthRedirectEnvelope(jsonResponse({ redirect: true, url: "https://attacker.example/login" }), workerOrigin),
    /untrusted redirect URL/,
  );
});

test("rejects an unexpected path", async () => {
  await assert.rejects(
    validateOAuthRedirectEnvelope(jsonResponse({ redirect: true, url: `${workerOrigin}/admin` }), workerOrigin),
    /untrusted redirect URL/,
  );
});

test("rejects a protocol-relative external redirect URL", async () => {
  await assert.rejects(
    validateOAuthRedirectEnvelope(jsonResponse({ redirect: true, url: "//attacker.example/login" }), workerOrigin),
    /untrusted redirect URL/,
  );
});
