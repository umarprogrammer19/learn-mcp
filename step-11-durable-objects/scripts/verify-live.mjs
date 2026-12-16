import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

const BASE_URL = "https://learn-mcp-step-11.uf-firstmcp.workers.dev";
const MCP_URL = `${BASE_URL}/mcp`;
const CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

const TENANTS = [
  {
    key: "shared",
    name: "Axora",
    email: "umarofficial0121@gmail.com",
    expectedOrgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
    expectedTier: "shared",
  },
  {
    key: "enterprise",
    name: "Stockroom Enterprise",
    email: "enterprise@axora.com",
    expectedOrgId: "b35d58ac-254f-488c-934d-a37b9eb2a7dd",
    expectedTier: "enterprise",
  },
];

function promptHidden(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Interactive TTY is required for hidden password input."));
      return;
    }
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          reject(new Error("Aborted by user."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function extractCookies(res, jar) {
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const [pair] = sc.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function runOAuthPkce(email, password) {
  const jar = new Map();
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(16));

  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", MCP_URL);
  authUrl.searchParams.set("scope", "openid profile email");
  authUrl.searchParams.set("state", state);

  const authRes = await fetch(authUrl, { redirect: "manual" });
  extractCookies(authRes, jar);
  let loginLoc;
  if (authRes.status === 302 || authRes.status === 301) {
    loginLoc = new URL(authRes.headers.get("location"), BASE_URL);
  } else if (authRes.status === 200) {
    const bodyText = await authRes.text();
    let parsed = null;
    try { parsed = JSON.parse(bodyText); } catch {}
    if (parsed && typeof parsed.url === "string") {
      loginLoc = new URL(parsed.url, BASE_URL);
    } else {
      throw new Error(`Authorize returned 200 without redirect url: ${bodyText.slice(0, 200)}`);
    }
  } else {
    throw new Error(`Expected 302 or 200 from authorize, got ${authRes.status}`);
  }
  const oauthQuery = loginLoc.search.slice(1);
  assert.ok(oauthQuery.includes("sig="), "Authorize redirect missing signed oauth_query");

  const signInRes = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE_URL,
      cookie: cookieHeader(jar),
    },
    body: JSON.stringify({ email, password, oauth_query: oauthQuery }),
  });
  extractCookies(signInRes, jar);
  assert.equal(signInRes.status, 200, `Sign-in failed for ${email}: HTTP ${signInRes.status}`);
  const signInJson = await signInRes.json();
  assert.ok(typeof signInJson.url === "string", "Sign-in response missing consent redirect url");

  const consentUrl = new URL(signInJson.url, BASE_URL);
  let callbackUrl;
  if (consentUrl.origin === new URL(REDIRECT_URI).origin && consentUrl.searchParams.has("code")) {
    callbackUrl = consentUrl;
  } else {
    const consentQuery = consentUrl.search.slice(1) || oauthQuery;

    const consentRes = await fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE_URL,
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    });
    extractCookies(consentRes, jar);
    if (consentRes.status !== 200) {
      const errText = await consentRes.text().catch(() => "");
      throw new Error(`Consent failed: HTTP ${consentRes.status} — ${errText.slice(0, 200)}`);
    }
    const consentJson = await consentRes.json();
    callbackUrl = new URL(consentJson.url);
  }
  assert.equal(callbackUrl.searchParams.get("state"), state, "OAuth state mismatch");
  const code = callbackUrl.searchParams.get("code");
  assert.ok(code, "Missing authorization code on callback");

  const tokenRes = await fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
      resource: MCP_URL,
    }),
  });
  if (tokenRes.status !== 200) {
    const errText = await tokenRes.text().catch(() => "");
    throw new Error(`Token exchange failed: HTTP ${tokenRes.status} — ${errText.slice(0, 300)}`);
  }
  const tokenJson = await tokenRes.json();
  assert.ok(typeof tokenJson.access_token === "string" && tokenJson.access_token.length > 20, "Missing access_token");
  return tokenJson.access_token;
}

async function connectMcp(accessToken) {
  const client = new Client(
    { name: "step-11-live-verifier", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: (input, init) => {
      const req = new Request(input, init);
      req.headers.set("Authorization", `Bearer ${accessToken}`);
      return fetch(req);
    },
  });
  await client.connect(transport);
  return { client, skills: new SkillsClient(client) };
}

function getErrorText(res) {
  return (res.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

async function main() {
  const rateLimitOnly = process.argv.includes("--rate-limit-only");
  const passwords = {};
  for (const t of TENANTS) {
    passwords[t.key] = await promptHidden(`Enter password for ${t.name} (${t.email}): `);
  }

  const sessions = {};
  for (const t of TENANTS) {
    const token = await runOAuthPkce(t.email, passwords[t.key]);
    const conn = await connectMcp(token);
    sessions[t.key] = { tenant: t, ...conn };
    console.log(`[PASS] OAuth PKCE + MCP connect: ${t.name} (${t.email})`);
  }

  try {
    const formSamples = {};

    if (!rateLimitOnly) {
      // 1. Core read tools, widgets, skills, and draft lifecycle for both tenants
      for (const t of TENANTS) {
      const { client, skills } = sessions[t.key];

      const companiesRes = await client.callTool({ name: "list_my_companies", arguments: {} });
      assert.ok(!companiesRes.isError, "list_my_companies failed");
      const companies = companiesRes.structuredContent;
      assert.equal(companies.currentOrgId, t.expectedOrgId, `Wrong orgId for ${t.name}`);
      const current = companies.companies.find((c) => c.orgId === t.expectedOrgId);
      assert.equal(current?.tier, t.expectedTier, `Wrong tier for ${t.name}`);
      assert.equal(current?.role, "admin", `Expected admin role for ${t.name}`);

      const settingsRes = await client.callTool({ name: "get_company_settings", arguments: {} });
      assert.ok(!settingsRes.isError, "get_company_settings failed");
      assert.equal(settingsRes.structuredContent.orgId, t.expectedOrgId);

      const ordersRes = await client.callTool({ name: "list_orders", arguments: { limit: 3 } });
      assert.ok(!ordersRes.isError, "list_orders failed");

      const summaryRes = await client.callTool({ name: "get_sales_summary", arguments: { groupBy: "month" } });
      assert.ok(!summaryRes.isError, "get_sales_summary failed");

      const formRes = await client.callTool({ name: "open_order_form", arguments: {} });
      assert.ok(!formRes.isError, "open_order_form failed");
      const customers = formRes.structuredContent.customers ?? [];
      const products = formRes.structuredContent.products ?? [];
      assert.ok(customers.length > 0 && products.length > 0, `No customers/products for ${t.name}`);
      formSamples[t.key] = { customer: customers[0], product: products[0] };

      const { resources } = await client.listResources();
      const uris = resources.map((r) => r.uri).sort();
      assert.deepEqual(uris, [
        "ui://widgets/order-form.html",
        "ui://widgets/orders-table.html",
        "ui://widgets/sales-chart.html",
      ]);

      assert.equal(skills.supported, true, "Skills extension not advertised");
      const listRes = await skills.list();
      assert.equal(listRes.cacheScope, "private");
      assert.deepEqual(
        listRes.skills.map((s) => s.uri).sort(),
        ["skill://company-playbook/SKILL.md", "skill://monthly-sales-review/SKILL.md"],
      );

      // Strict orgId rejection on draft write
      const strictReject = await client.callTool({
        name: "add_to_draft",
        arguments: {
          orgId: t.expectedOrgId,
          customerId: customers[0].customer_id,
          productId: products[0].product_id,
          quantity: 1,
        },
      });
      assert.equal(strictReject.isError, true, "Extra orgId argument must be rejected");

      // Draft lifecycle: clear -> add -> view -> update -> clear -> view empty -> add -> submit -> view empty
      const c1 = await client.callTool({ name: "clear_draft", arguments: {} });
      assert.ok(!c1.isError, `Initial clear_draft failed for ${t.name}`);

      const a1 = await client.callTool({
        name: "add_to_draft",
        arguments: {
          customerId: customers[0].customer_id,
          productId: products[0].product_id,
          quantity: 1,
        },
      });
      assert.ok(!a1.isError, `add_to_draft failed for ${t.name}: ${getErrorText(a1)}`);
      assert.equal(a1.structuredContent.draft.items.length, 1);

      const v1 = await client.callTool({ name: "view_draft", arguments: {} });
      assert.ok(!v1.isError, `view_draft failed for ${t.name}`);
      assert.equal(v1.structuredContent.draft.items[0].quantity, 1);

      const a2 = await client.callTool({
        name: "add_to_draft",
        arguments: {
          customerId: customers[0].customer_id,
          productId: products[0].product_id,
          quantity: 2,
        },
      });
      assert.ok(!a2.isError, `add_to_draft update failed for ${t.name}`);
      assert.equal(a2.structuredContent.draft.items[0].quantity, 2);

      const c2 = await client.callTool({ name: "clear_draft", arguments: {} });
      assert.ok(!c2.isError, `clear_draft failed for ${t.name}`);

      const v2 = await client.callTool({ name: "view_draft", arguments: {} });
      assert.ok(!v2.isError);
      assert.equal(v2.structuredContent.draft, null, `Draft must be null after clear for ${t.name}`);

      const a3 = await client.callTool({
        name: "add_to_draft",
        arguments: {
          customerId: customers[0].customer_id,
          productId: products[0].product_id,
          quantity: 1,
        },
      });
      assert.ok(!a3.isError, `add_to_draft before submit failed for ${t.name}`);

      const subRes = await client.callTool({ name: "submit_draft", arguments: {} });
      assert.ok(!subRes.isError, `submit_draft failed for ${t.name}: ${getErrorText(subRes)}`);
      const orderId = subRes.structuredContent?.order?.order_id ?? subRes.structuredContent?.orderId;
      assert.ok(orderId, `submit_draft did not return orderId for ${t.name}`);

      const v3 = await client.callTool({ name: "view_draft", arguments: {} });
      assert.ok(!v3.isError);
      assert.equal(v3.structuredContent.draft, null, `Draft must be cleared after submit for ${t.name}`);

      console.log(`[PASS] Tenant ${t.name} (${t.expectedTier}): reads, widgets, skills, and draft->submit (orderId=${orderId}) verified!`);
    }

    // 2. Cross-tenant draft isolation
    const axora = sessions.shared;
    const ent = sessions.enterprise;
    const axSample = formSamples.shared;

    const axDraft = await axora.client.callTool({
      name: "add_to_draft",
      arguments: {
        customerId: axSample.customer.customer_id,
        productId: axSample.product.product_id,
        quantity: 1,
      },
    });
    assert.ok(!axDraft.isError, "Axora add_to_draft for isolation check failed");

    const entView = await ent.client.callTool({ name: "view_draft", arguments: {} });
    assert.ok(!entView.isError);
    assert.equal(entView.structuredContent.draft, null, "Enterprise must NOT see Axora draft!");
    await axora.client.callTool({ name: "clear_draft", arguments: {} });
    console.log("[PASS] Cross-tenant UserState DO draft isolation verified!");
    } else {
      console.log("[INFO] --rate-limit-only enabled: skipping order creation and draft submission.");
    }

    // 3. Concurrent write rate limit (20/min) on Axora + Enterprise independence + recovery
    // Firing 24 concurrent clear_draft calls guarantees > 20 writes within the same 60s window
    // regardless of how long earlier steps took.
    const axora = sessions.shared;
    const ent = sessions.enterprise;
    const burstSize = 24;
    const burstStartMs = Date.now();
    const settled = await Promise.allSettled(
      Array.from({ length: burstSize }, () => axora.client.callTool({ name: "clear_draft", arguments: {} })),
    );
    const burstElapsedMs = Date.now() - burstStartMs;

    const accepted = [];
    const rateLimited = [];
    const otherToolErrors = [];
    const transportErrors = [];

    for (const item of settled) {
      if (item.status === "rejected") {
        transportErrors.push(item.reason instanceof Error ? item.reason.message : String(item.reason));
        continue;
      }
      const res = item.value;
      if (!res.isError) {
        accepted.push(res);
        continue;
      }
      const text = getErrorText(res);
      if (/rate limit exceeded/i.test(text) && /please wait \d+ second/i.test(text)) {
        rateLimited.push(text);
      } else {
        otherToolErrors.push(text);
      }
    }

    console.log(
      `[DIAG] tool=clear_draft sameUser=true sameOrg=true sameDO=true total=${burstSize} accepted=${accepted.length} rateLimited=${rateLimited.length} otherToolErrors=${otherToolErrors.length} transportErrors=${transportErrors.length} elapsedMs=${burstElapsedMs}`,
    );

    assert.equal(transportErrors.length, 0, `Unexpected transport errors: ${transportErrors.join("; ")}`);
    assert.equal(otherToolErrors.length, 0, `Unexpected tool errors: ${otherToolErrors.join("; ")}`);
    assert.ok(accepted.length <= 20, `Accepted ${accepted.length} > 20 in rolling minute`);
    assert.ok(rateLimited.length >= burstSize - 20, `Expected at least ${burstSize - 20} rate-limited rejections, got ${rateLimited.length}`);
    assert.ok(burstElapsedMs < 60_000, `Concurrent burst exceeded 60s window (${burstElapsedMs}ms)`);

    // Enterprise DO must remain unaffected while Axora is rate-limited
    const entWriteWhileAxoraLimited = await ent.client.callTool({ name: "clear_draft", arguments: {} });
    assert.ok(!entWriteWhileAxoraLimited.isError, "Enterprise DO should not be affected by Axora rate limit");

    console.log(
      `[PASS] Concurrent rate limit verified (accepted=${accepted.length}, rateLimited=${rateLimited.length}; Enterprise unaffected). Waiting 62s for window recovery...`,
    );

    await new Promise((r) => setTimeout(r, 62_000));
    const recovered = await axora.client.callTool({ name: "clear_draft", arguments: {} });
    assert.ok(!recovered.isError, `Expected rate-limit recovery after 62s, got: ${getErrorText(recovered)}`);
    console.log("[PASS] Rolling-window rate-limit recovery verified after 62s!");
  } finally {
    await Promise.allSettled([
      sessions.shared?.client.close(),
      sessions.enterprise?.client.close(),
    ]);
  }
}

main().catch((err) => {
  console.error("LIVE VERIFICATION FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
