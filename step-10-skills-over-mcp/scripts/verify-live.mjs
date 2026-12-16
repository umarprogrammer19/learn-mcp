import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

const BASE_URL = "https://learn-mcp-step-10.uf-firstmcp.workers.dev";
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
    expectedBinding: "HYPERDRIVE",
  },
  {
    key: "enterprise",
    name: "Stockroom Enterprise",
    email: "enterprise@axora.com",
    expectedOrgId: "b35d58ac-254f-488c-934d-a37b9eb2a7dd",
    expectedTier: "enterprise",
    expectedBinding: "HYPERDRIVE_ENTERPRISE",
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
  assert.equal(consentRes.status, 200, `Consent failed: HTTP ${consentRes.status}`);
  const consentJson = await consentRes.json();
  const callbackUrl = new URL(consentJson.url);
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
    { name: "step-10-live-verifier", version: "1.0.0" },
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

async function main() {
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
    // 1. Verify tenant identity, companies, tools, widgets, and initial skills for each tenant
    const initialDigests = {};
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

      const { resources } = await client.listResources();
      const uris = resources.map((r) => r.uri).sort();
      assert.deepEqual(uris, [
        "ui://widgets/order-form.html",
        "ui://widgets/orders-table.html",
        "ui://widgets/sales-chart.html",
      ]);
      for (const uri of uris) {
        const resRead = await client.readResource({ uri });
        assert.ok((resRead.contents[0]?.text ?? "").includes("<!doctype html>"), `Widget HTML missing for ${uri}`);
      }

      assert.equal(skills.supported, true, "Skills extension not advertised");
      const listRes = await skills.list();
      assert.equal(listRes.cacheScope, "private", "skills/list cacheScope must be private");
      const skillUris = listRes.skills.map((s) => s.uri).sort();
      assert.deepEqual(skillUris, [
        "skill://company-playbook/SKILL.md",
        "skill://monthly-sales-review/SKILL.md",
      ]);

      const sharedGet = await skills.get("skill://monthly-sales-review/SKILL.md");
      assert.equal(sharedGet.cacheScope, "private");
      const sharedFile = await skills.read(sharedGet.skill);
      assert.equal(sharedFile.verified, true);
      assert.ok(sharedFile.text.includes("get_sales_summary"));

      const playbookGet = await skills.get("skill://company-playbook/SKILL.md");
      assert.equal(playbookGet.cacheScope, "private");
      const playbookFile = await skills.read(playbookGet.skill);
      assert.equal(playbookFile.verified, true);
      initialDigests[t.key] = playbookGet.skill.resources[0].digest;

      // Cross-tenant URI attempt must fail
      let crossFailed = false;
      try {
        await skills.get("skill://other-company/company-playbook/SKILL.md");
      } catch {
        crossFailed = true;
      }
      assert.equal(crossFailed, true, "Unknown/cross-tenant skill URI must be rejected");

      console.log(`[PASS] Tenant ${t.name}: tools, 3 widgets, skills/list+get+read verified (digest=${initialDigests[t.key].slice(0, 18)}...)`);
    }

    // 2. Verify admin update_company_playbook + digest change + isolation + strict orgId rejection + restore
    const axora = sessions.shared;
    const ent = sessions.enterprise;

    const strictReject = await axora.client.callTool({
      name: "update_company_playbook",
      arguments: {
        orgId: TENANTS[1].expectedOrgId,
        salesTargets: "Should reject",
        productTerms: "Should reject",
        signOffSteps: "Should reject",
      },
    });
    assert.equal(strictReject.isError, true, "Extra orgId argument must be rejected");

    const marker = `Live Verification Marker ${Date.now()}`;
    const updateRes = await axora.client.callTool({
      name: "update_company_playbook",
      arguments: {
        salesTargets: `${marker}: Axora target PKR 3,000,000.`,
        productTerms: "Axora net-15 cold-chain terms.",
        signOffSteps: "1. Verify list_orders. 2. Manager sign-off.",
      },
    });
    assert.ok(!updateRes.isError, "Axora admin update_company_playbook failed");

    const axoraAfter = await axora.skills.get("skill://company-playbook/SKILL.md");
    const axoraAfterDigest = axoraAfter.skill.resources[0].digest;
    assert.notEqual(axoraAfterDigest, initialDigests.shared, "Axora digest must change after update");
    const axoraAfterFile = await axora.skills.read(axoraAfter.skill);
    assert.ok(axoraAfterFile.text.includes(marker), "Updated playbook content missing in Axora skill");

    // Enterprise must NOT see Axora marker and its digest must be unchanged
    const entAfter = await ent.skills.get("skill://company-playbook/SKILL.md");
    assert.equal(entAfter.skill.resources[0].digest, initialDigests.enterprise, "Enterprise digest changed unexpectedly");
    const entAfterFile = await ent.skills.read(entAfter.skill);
    assert.ok(!entAfterFile.text.includes(marker), "Cross-tenant leak detected in Enterprise playbook!");

    // Restore Axora playbook to clean default text
    const restoreRes = await axora.client.callTool({
      name: "update_company_playbook",
      arguments: {
        salesTargets: "Track monthly revenue and order volume against the prior-month baseline.",
        productTerms: "Standard net-30 wholesale terms unless otherwise specified on the order.",
        signOffSteps: "1. Verify order totals with list_orders. 2. Summarize variances. 3. Flag high-value orders for manager sign-off.",
      },
    });
    assert.ok(!restoreRes.isError, "Failed to restore Axora playbook");

    console.log("[PASS] Live update_company_playbook, digest change, cross-tenant isolation, strict orgId rejection, and restore verified!");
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
