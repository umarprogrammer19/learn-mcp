import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

const BASE_URL = "https://learn-mcp-step-13.fde-hackathon-second.workers.dev";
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
    { name: "step-13-live-verifier", version: "1.0.0" },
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
    const importIds = {};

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

      const { resources } = await client.listResources();
      assert.deepEqual(
        resources.map((r) => r.uri).sort(),
        [
          "ui://widgets/order-form.html",
          "ui://widgets/orders-table.html",
          "ui://widgets/sales-chart.html",
        ],
      );

      assert.equal(skills.supported, true, "Skills extension not advertised");
      const listRes = await skills.list();
      assert.equal(listRes.cacheScope, "private");

      // Strict orgId rejection on bulk_import_orders
      const strictReject = await client.callTool({
        name: "bulk_import_orders",
        arguments: {
          orgId: t.expectedOrgId,
          csv: "customer_id,product_id,quantity,order_date\nc1,p1,1,2026-12-17",
        },
      });
      assert.equal(strictReject.isError, true, "Extra orgId argument must be rejected");

      // Invalid header rejection
      const badHeader = await client.callTool({
        name: "bulk_import_orders",
        arguments: { csv: "bad,header\n1,2" },
      });
      assert.equal(badHeader.isError, true, "Invalid CSV header must be rejected");

      // Enqueue 3 rows: 2 valid + 1 deliberately invalid quantity (0)
      const cId = customers[0].customer_id;
      const pId = products[0].product_id;
      const csv = [
        "customer_id,product_id,quantity,order_date",
        `${cId},${pId},1,2026-12-17`,
        `${cId},${pId},2,2026-12-17`,
        `${cId},${pId},0,2026-12-17`,
      ].join("\n");

      const enqueueRes = await client.callTool({
        name: "bulk_import_orders",
        arguments: { csv },
      });
      assert.ok(!enqueueRes.isError, `bulk_import_orders failed for ${t.name}: ${getErrorText(enqueueRes)}`);
      const importId = enqueueRes.structuredContent.importId;
      assert.ok(importId, `Missing importId for ${t.name}`);
      assert.equal(enqueueRes.structuredContent.totalRows, 3);
      assert.equal(enqueueRes.structuredContent.batchCount, 1);
      importIds[t.key] = importId;

      // Poll get_import_status until queue consumer finishes
      let status = null;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const stRes = await client.callTool({
          name: "get_import_status",
          arguments: { importId },
        });
        assert.ok(!stRes.isError, `get_import_status failed: ${getErrorText(stRes)}`);
        status = stRes.structuredContent;
        if (status.finished) break;
        await new Promise((r) => setTimeout(r, 1500));
      }

      assert.ok(status && status.finished, `Queue import timed out for ${t.name} (last status=${status?.status})`);
      assert.equal(status.status, "completed_with_errors", `Unexpected status for ${t.name}: ${status.status}`);
      assert.equal(status.processedRows, 2, `Expected 2 processedRows for ${t.name}`);
      assert.equal(status.failedRows, 1, `Expected 1 failedRows for ${t.name}`);
      assert.equal(status.pendingRows, 0);
      assert.equal(status.failures[0]?.rowNumber, 3);

      console.log(
        `[PASS] Tenant ${t.name} (${t.expectedTier}): direct TLS + Queue bulk_import_orders/get_import_status verified (importId=${importId}, done=2, failed=1)!`,
      );
    }

    // Cross-tenant get_import_status isolation
    const axora = sessions.shared;
    const ent = sessions.enterprise;

    const entReadsAxora = await ent.client.callTool({
      name: "get_import_status",
      arguments: { importId: importIds.shared },
    });
    assert.equal(entReadsAxora.isError, true, "Enterprise must NOT read Axora import status!");

    const axoraReadsEnt = await axora.client.callTool({
      name: "get_import_status",
      arguments: { importId: importIds.enterprise },
    });
    assert.equal(axoraReadsEnt.isError, true, "Axora must NOT read Enterprise import status!");

    console.log("[PASS] Cross-tenant get_import_status isolation verified!");

    // Step 13: Cloudflare Workflows (start_sales_report, get_report_status, approve_report, isolation, publish)
    const reportIds = {};
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const startRes = await client.callTool({
        name: "start_sales_report",
        arguments: { year: 2026 },
      });
      assert.ok(!startRes.isError, `start_sales_report failed for ${t.name}: ${getErrorText(startRes)}`);
      const runId = startRes.structuredContent.runId;
      assert.ok(runId, `Missing runId for ${t.name}`);
      reportIds[t.key] = runId;

      let reportStatus = null;
      const wfDeadline = Date.now() + 45_000;
      while (Date.now() < wfDeadline) {
        const stRes = await client.callTool({
          name: "get_report_status",
          arguments: { runId },
        });
        assert.ok(!stRes.isError, `get_report_status failed for ${t.name}: ${getErrorText(stRes)}`);
        reportStatus = stRes.structuredContent;
        if (reportStatus.status === "awaiting_approval" || reportStatus.status === "failed" || reportStatus.status === "refused") {
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      assert.equal(
        reportStatus?.status,
        "awaiting_approval",
        `Expected awaiting_approval for ${t.name}, got ${reportStatus?.status} (${reportStatus?.errorMessage ?? reportStatus?.refusalReason ?? ""})`,
      );
      console.log(`[PASS] Tenant ${t.name}: Workflow reached awaiting_approval (runId=${runId})!`);
    }

    // Cross-tenant report status & approval isolation
    const entReadsAxoraReport = await ent.client.callTool({
      name: "get_report_status",
      arguments: { runId: reportIds.shared },
    });
    assert.equal(entReadsAxoraReport.isError, true, "Enterprise must NOT read Axora report status!");

    const axoraReadsEntReport = await axora.client.callTool({
      name: "get_report_status",
      arguments: { runId: reportIds.enterprise },
    });
    assert.equal(axoraReadsEntReport.isError, true, "Axora must NOT read Enterprise report status!");

    const entApprovesAxoraReport = await ent.client.callTool({
      name: "approve_report",
      arguments: { runId: reportIds.shared, approved: true },
    });
    assert.equal(entApprovesAxoraReport.isError, true, "Enterprise must NOT approve Axora report!");

    const axoraApprovesEntReport = await axora.client.callTool({
      name: "approve_report",
      arguments: { runId: reportIds.enterprise, approved: true },
    });
    assert.equal(axoraApprovesEntReport.isError, true, "Axora must NOT approve Enterprise report!");
    console.log("[PASS] Cross-tenant get_report_status & approve_report isolation verified!");

    // Authorized approval & published verification
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const runId = reportIds[t.key];
      const appRes = await client.callTool({
        name: "approve_report",
        arguments: { runId, approved: true },
      });
      assert.ok(!appRes.isError, `approve_report failed for ${t.name}: ${getErrorText(appRes)}`);

      let finalStatus = null;
      const pubDeadline = Date.now() + 45_000;
      while (Date.now() < pubDeadline) {
        const stRes = await client.callTool({
          name: "get_report_status",
          arguments: { runId },
        });
        assert.ok(!stRes.isError, `get_report_status failed after approval for ${t.name}: ${getErrorText(stRes)}`);
        finalStatus = stRes.structuredContent;
        if (finalStatus.status === "published" || finalStatus.status === "failed" || finalStatus.status === "refused") {
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      assert.equal(
        finalStatus?.status,
        "published",
        `Expected published for ${t.name}, got ${finalStatus?.status} (${finalStatus?.errorMessage ?? finalStatus?.refusalReason ?? ""})`,
      );
      assert.ok(finalStatus.publishedAt, `Expected publishedAt for ${t.name}`);
      assert.ok(finalStatus.summary && finalStatus.summary.totalOrders >= 0, `Expected summary for ${t.name}`);

      // Duplicate approval must be rejected
      const dupRes = await client.callTool({
        name: "approve_report",
        arguments: { runId, approved: true },
      });
      assert.equal(dupRes.isError, true, `Duplicate approve_report must be rejected for ${t.name}`);

      console.log(
        `[PASS] Tenant ${t.name}: Workflow approved & published (runId=${runId}, totalOrders=${finalStatus.summary.totalOrders}, totalRevenue=${finalStatus.summary.totalRevenue}) + duplicate approval rejected!`,
      );
    }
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
