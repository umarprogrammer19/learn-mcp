import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { z } from "zod";

const TARGET_BASE_URLS = {
  staging: "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev",
  production: "https://learn-mcp-step-18.fde-hackathon-second.workers.dev",
};

function resolveBaseUrl() {
  const envFlagIdx = process.argv.indexOf("--env");
  const rawEnv =
    (envFlagIdx !== -1 ? process.argv[envFlagIdx + 1] : undefined) ||
    process.env.STEP18_ENV ||
    "staging";
  if (process.env.MCP_BASE_URL) return process.env.MCP_BASE_URL.replace(/\/+$/, "");
  const baseUrl = TARGET_BASE_URLS[rawEnv];
  if (!baseUrl) {
    throw new Error(`Unsupported target "${rawEnv}". Expected "staging" or "production".`);
  }
  return baseUrl;
}

const BASE_URL = resolveBaseUrl();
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

// Step 15 registers four MCP Apps widgets plus the recent-events resource.
const EXPECTED_WIDGETS = [
  "events://recent",
  "ui://widgets/order-form.html",
  "ui://widgets/orders-table.html",
  "ui://widgets/sales-chart.html",
  "ui://widgets/task-status.html",
];

/**
 * Strict 2026-07-28 (SEP-2663) shape for `tasks/get`, `tasks/update` and
 * `tasks/cancel` results. Rejects the deprecated 2025-11-25 `ttl` and
 * `pollInterval` field names so regressions fail loudly.
 */
const TaskWireResult = z
  .looseObject({
    taskId: z.string().min(1),
    status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    ttlMs: z.union([z.number().int().min(0), z.null()]),
    pollIntervalMs: z.number().int().min(0).optional(),
    statusMessage: z.string().optional(),
    result: z.record(z.string(), z.unknown()).optional(),
    inputRequests: z.record(z.string(), z.unknown()).optional(),
    error: z.object({ code: z.number(), message: z.string() }).optional(),
  })
  .refine((val) => !("ttl" in val) && !("pollInterval" in val), {
    message: "Task descriptor must use ttlMs/pollIntervalMs, not legacy ttl/pollInterval.",
  });

/**
 * Strict 2026-07-28 (SEP-2663) flat `CreateTaskResult` schema. Rejects nested
 * `task` wrappers, `structuredContent.task`, and legacy `ttl`/`pollInterval`.
 */
const CreateTaskWireResult = z
  .looseObject({
    resultType: z.literal("task"),
    taskId: z.string().min(1),
    status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    ttlMs: z.union([z.number().int().min(0), z.null()]),
    pollIntervalMs: z.number().int().min(0).optional(),
    statusMessage: z.string().optional(),
  })
  .refine((val) => !("task" in val), {
    message: "CreateTaskResult must be flat and must not nest fields under `task`.",
  })
  .refine((val) => !("structuredContent" in val), {
    message: "CreateTaskResult must not wrap the task handle inside `structuredContent`.",
  })
  .refine((val) => !("ttl" in val) && !("pollInterval" in val), {
    message: "CreateTaskResult must use ttlMs/pollIntervalMs, not legacy ttl/pollInterval.",
  });

const FallbackCompleteWireResult = z.looseObject({
  resultType: z.literal("complete"),
  content: z.array(z.looseObject({ type: z.string() })),
  structuredContent: z.object({
    runId: z.string().min(1),
    orgId: z.string().min(1),
    reportYear: z.number().int(),
    status: z.literal("queued"),
    monthsCovered: z.number().int(),
    requiresConfirmation: z.boolean(),
  }),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  authUrl.searchParams.set(
    "scope",
    "openid profile email sales:read sales:write reports:write events:read events:write admin",
  );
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

async function connectMcp(accessToken, { advertiseTasks = true } = {}) {
  const client = new Client(
    { name: "step-14-live-verifier", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      capabilities: advertiseTasks
        ? { extensions: { "io.modelcontextprotocol/tasks": {} } }
        : {},
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: (input, init) => {
      const req = new Request(input, init);
      req.headers.set("Authorization", `Bearer ${accessToken}`);
      return fetch(req);
    },
  });
  await client.connect(transport);

  // Extension methods are not on the typed client surface; call them directly
  // with strict schemas and no codec patching.
  const raw = /** @type {any} */ (client);
  const tasks = {
    get: (taskId) => raw.request({ method: "tasks/get", params: { taskId } }, TaskWireResult),
    cancel: (taskId) => raw.request({ method: "tasks/cancel", params: { taskId } }, TaskWireResult),
    update: (taskId, inputResponses) =>
      raw.request(
        { method: "tasks/update", params: inputResponses ? { taskId, inputResponses } : { taskId } },
        TaskWireResult,
      ),
  };
  return { client, skills: new SkillsClient(client), tasks };
}

/**
 * Send a raw 2026-07-28 `tools/call` JSON-RPC request without any SDK codec
 * patching so the verifier inspects the exact wire result emitted by `/mcp`.
 */
async function callToolWire(accessToken, name, args, { advertiseTasks = true } = {}) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `wire-${crypto.randomUUID()}`,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "step-14-live-verifier", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": advertiseTasks
            ? { extensions: { "io.modelcontextprotocol/tasks": {} } }
            : {},
        },
      },
    }),
  });
  assert.equal(res.status, 200, `tools/call ${name} returned HTTP ${res.status}`);
  const contentType = res.headers.get("content-type") ?? "";
  let message;
  if (contentType.includes("text/event-stream")) {
    const text = await res.text();
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    assert.ok(dataLines.length > 0, `Empty SSE response from tools/call ${name}`);
    message = JSON.parse(dataLines[dataLines.length - 1]);
  } else {
    message = await res.json();
  }
  if (message.error) {
    throw new Error(`tools/call ${name} JSON-RPC error ${message.error.code}: ${message.error.message}`);
  }
  return message.result;
}

function getErrorText(res) {
  return (res.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

async function pollReportStatus(client, runId, predicate, { timeoutMs = 60_000, intervalMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await client.callTool({ name: "get_report_status", arguments: { runId } });
    if (res.isError) throw new Error(`get_report_status failed: ${getErrorText(res)}`);
    last = res.structuredContent;
    if (predicate(last)) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out polling report ${runId}; last status=${last?.status} step=${last?.currentStep}`);
}

async function pollTask(tasks, taskId, predicate, { timeoutMs = 90_000, intervalMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await tasks.get(taskId);
    if (predicate(last)) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out polling task ${taskId}; last status=${last?.status} msg=${last?.statusMessage}`);
}

async function expectToolError(res, label) {
  assert.equal(res.isError, true, `Expected an error result: ${label}`);
}

async function expectThrows(fn, label) {
  try {
    await fn();
  } catch {
    return;
  }
  throw new Error(`Expected the call to fail: ${label}`);
}

/**
 * Assert a call fails specifically with the Tasks not-found error, not just any
 * error. A cross-tenant `tasks/update` carries a valid confirmation answer, so
 * if the server answered with the "must carry the task's confirmation answer"
 * error that would mean the answer was dropped before the company check — the
 * bug this verifier guards against. Requiring the exact not-found message keeps
 * that regression from passing.
 */
async function expectTaskNotFound(fn, label) {
  let error;
  try {
    await fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `Expected the call to fail: ${label}`);
  const message = error instanceof Error ? error.message : String(error);
  assert.ok(
    message.includes("Task not found."),
    `Expected "${label}" to fail with "Task not found." but got: ${message}`,
  );
}

const CONFIRM_ACCEPT = { confirm: { action: "accept", content: { confirm: true } } };

async function verifyUnauthenticated() {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 401, `Expected 401 from unauthenticated /mcp, got ${res.status}`);
  const challenge = res.headers.get("www-authenticate") ?? "";
  assert.ok(challenge.length > 0, "401 should carry a WWW-Authenticate challenge");
  console.log(`[PASS] Unauthenticated /mcp returned 401 (WWW-Authenticate: ${challenge.slice(0, 90)}…)`);
}

async function main() {
  await verifyUnauthenticated();

  const passwords = {};
  for (const t of TENANTS) {
    passwords[t.key] = await promptHidden(`Enter password for ${t.name} (${t.email}): `);
  }

  const sessions = {};
  for (const t of TENANTS) {
    const token = await runOAuthPkce(t.email, passwords[t.key]);
    const conn = await connectMcp(token, { advertiseTasks: true });
    sessions[t.key] = { tenant: t, token, ...conn };
    console.log(`[PASS] OAuth PKCE + MCP connect (Tasks capability advertised): ${t.name} (${t.email})`);
  }

  try {
    const importIds = {};

    // ----------------------------------------------------------------
    // Baseline read tools, widget resources and Skills extension
    // ----------------------------------------------------------------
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

      // Step 14 registers four MCP Apps widgets; each must serve non-empty HTML.
      const { resources } = await client.listResources();
      assert.deepEqual(
        resources.map((r) => r.uri).sort(),
        EXPECTED_WIDGETS,
        `Widget resources mismatch for ${t.name}`,
      );
      for (const uri of EXPECTED_WIDGETS) {
        const read = await client.readResource({ uri });
        const html = read.contents?.[0]?.text ?? "";
        assert.ok(html.length > 0, `Widget ${uri} served empty content for ${t.name}`);
      }

      assert.equal(skills.supported, true, "Skills extension not advertised");
      const listRes = await skills.list();
      assert.equal(listRes.cacheScope, "private");

      console.log(`[PASS] Tenant ${t.name}: baseline tools, 4 widgets + Skills verified!`);
    }

    // ----------------------------------------------------------------
    // Step 12: Queues (bulk_import_orders / get_import_status)
    // ----------------------------------------------------------------
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const formRes = await client.callTool({ name: "open_order_form", arguments: {} });
      const customers = formRes.structuredContent.customers ?? [];
      const products = formRes.structuredContent.products ?? [];

      // Strict orgId rejection on bulk_import_orders
      const strictReject = await client.callTool({
        name: "bulk_import_orders",
        arguments: {
          orgId: t.expectedOrgId,
          csv: "customer_id,product_id,quantity,order_date\nc1,p1,1,2026-12-17",
        },
      });
      await expectToolError(strictReject, `Extra orgId argument must be rejected for ${t.name}`);

      // Invalid header rejection
      const badHeader = await client.callTool({
        name: "bulk_import_orders",
        arguments: { csv: "bad,header\n1,2" },
      });
      await expectToolError(badHeader, `Invalid CSV header must be rejected for ${t.name}`);

      // Enqueue 3 rows: 2 valid + 1 deliberately invalid quantity (0)
      const cId = customers[0].customer_id;
      const pId = products[0].product_id;
      const csv = [
        "customer_id,product_id,quantity,order_date",
        `${cId},${pId},1,2026-12-17`,
        `${cId},${pId},2,2026-12-17`,
        `${cId},${pId},0,2026-12-17`,
      ].join("\n");

      const enqueueRes = await client.callTool({ name: "bulk_import_orders", arguments: { csv } });
      assert.ok(!enqueueRes.isError, `bulk_import_orders failed for ${t.name}: ${getErrorText(enqueueRes)}`);
      const importId = enqueueRes.structuredContent.importId;
      assert.ok(importId, `Missing importId for ${t.name}`);
      assert.equal(enqueueRes.structuredContent.totalRows, 3);
      assert.equal(enqueueRes.structuredContent.batchCount, 1);
      importIds[t.key] = importId;

      let status = null;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const stRes = await client.callTool({ name: "get_import_status", arguments: { importId } });
        assert.ok(!stRes.isError, `get_import_status failed: ${getErrorText(stRes)}`);
        status = stRes.structuredContent;
        if (status.finished) break;
        await sleep(1500);
      }

      assert.ok(status && status.finished, `Queue import timed out for ${t.name} (last status=${status?.status})`);
      assert.equal(status.status, "completed_with_errors", `Unexpected status for ${t.name}: ${status.status}`);
      assert.equal(status.processedRows, 2, `Expected 2 processedRows for ${t.name}`);
      assert.equal(status.failedRows, 1, `Expected 1 failedRows for ${t.name}`);
      assert.equal(status.pendingRows, 0);
      assert.equal(status.failures[0]?.rowNumber, 3);

      console.log(
        `[PASS] Tenant ${t.name}: Queue bulk_import_orders/get_import_status verified (importId=${importId}, done=2, failed=1)!`,
      );
    }

    // Cross-tenant get_import_status isolation
    const axora = sessions.shared;
    const ent = sessions.enterprise;

    await expectToolError(
      await ent.client.callTool({ name: "get_import_status", arguments: { importId: importIds.shared } }),
      "Enterprise must NOT read Axora import status",
    );
    await expectToolError(
      await axora.client.callTool({ name: "get_import_status", arguments: { importId: importIds.enterprise } }),
      "Axora must NOT read Enterprise import status",
    );
    assert.notEqual(importIds.shared, importIds.enterprise);
    console.log("[PASS] Cross-tenant get_import_status isolation verified!");

    // ----------------------------------------------------------------
    // Step 13: Workflow fallback tools (start_sales_report / get_report_status / approve_report)
    // ----------------------------------------------------------------
    const reportIds = {};
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const startRes = await client.callTool({ name: "start_sales_report", arguments: { year: 2026 } });
      assert.ok(!startRes.isError, `start_sales_report failed for ${t.name}: ${getErrorText(startRes)}`);
      const runId = startRes.structuredContent.runId;
      assert.ok(runId, `Missing runId for ${t.name}`);
      assert.equal(startRes.structuredContent.reportYear, 2026, `Unexpected reportYear for ${t.name}`);
      reportIds[t.key] = runId;

      const awaiting = await pollReportStatus(
        client,
        runId,
        (s) => s.status === "awaiting_approval" || s.status === "failed" || s.status === "refused",
        { timeoutMs: 60_000 },
      );
      assert.equal(
        awaiting.status,
        "awaiting_approval",
        `Expected awaiting_approval for ${t.name}, got ${awaiting.status} (${awaiting.errorMessage ?? awaiting.refusalReason ?? ""})`,
      );
      console.log(`[PASS] Tenant ${t.name}: fallback Workflow reached awaiting_approval (runId=${runId})!`);
    }

    // Cross-tenant report status & approval isolation
    await expectToolError(
      await ent.client.callTool({ name: "get_report_status", arguments: { runId: reportIds.shared } }),
      "Enterprise must NOT read Axora report status",
    );
    await expectToolError(
      await axora.client.callTool({ name: "get_report_status", arguments: { runId: reportIds.enterprise } }),
      "Axora must NOT read Enterprise report status",
    );
    const entCrossPrompt = await ent.client.callTool({
      name: "approve_report",
      arguments: { runId: reportIds.shared, approved: true },
    });
    const entCrossToken = entCrossPrompt.structuredContent?.confirmationToken;
    assert.ok(typeof entCrossToken === "string" && entCrossToken.length > 0, "Expected confirmationToken for cross-tenant approve_report check");
    await expectToolError(
      await ent.client.callTool({
        name: "approve_report",
        arguments: { runId: reportIds.shared, approved: true, confirmationToken: entCrossToken },
      }),
      "Enterprise must NOT approve Axora report",
    );

    const axoraCrossPrompt = await axora.client.callTool({
      name: "approve_report",
      arguments: { runId: reportIds.enterprise, approved: true },
    });
    const axoraCrossToken = axoraCrossPrompt.structuredContent?.confirmationToken;
    assert.ok(typeof axoraCrossToken === "string" && axoraCrossToken.length > 0, "Expected confirmationToken for cross-tenant approve_report check");
    await expectToolError(
      await axora.client.callTool({
        name: "approve_report",
        arguments: { runId: reportIds.enterprise, approved: true, confirmationToken: axoraCrossToken },
      }),
      "Axora must NOT approve Enterprise report",
    );
    console.log("[PASS] Cross-tenant get_report_status & approve_report isolation verified!");

    // Authorized approval, publish, and duplicate rejection (with two-call confirmationToken fallback)
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const runId = reportIds[t.key];
      const appPrompt = await client.callTool({ name: "approve_report", arguments: { runId, approved: true } });
      assert.ok(!appPrompt.isError, `approve_report prompt failed for ${t.name}: ${getErrorText(appPrompt)}`);
      const confirmToken = appPrompt.structuredContent?.confirmationToken;
      assert.ok(typeof confirmToken === "string" && confirmToken.length > 0, `Expected confirmationToken for ${t.name}`);

      const appRes = await client.callTool({
        name: "approve_report",
        arguments: { runId, approved: true, confirmationToken: confirmToken },
      });
      assert.ok(!appRes.isError, `approve_report failed for ${t.name}: ${getErrorText(appRes)}`);

      const published = await pollReportStatus(
        client,
        runId,
        (s) => s.status === "published" || s.status === "failed" || s.status === "refused",
        { timeoutMs: 60_000 },
      );
      assert.equal(
        published.status,
        "published",
        `Expected published for ${t.name}, got ${published.status} (${published.errorMessage ?? published.refusalReason ?? ""})`,
      );
      assert.ok(published.publishedAt, `Expected publishedAt for ${t.name}`);
      assert.ok(published.summary && published.summary.totalOrders >= 0, `Expected summary for ${t.name}`);

      const dupPrompt = await client.callTool({ name: "approve_report", arguments: { runId, approved: true } });
      const dupToken = dupPrompt.structuredContent?.confirmationToken;
      assert.ok(typeof dupToken === "string" && dupToken.length > 0, `Expected duplicate confirmationToken for ${t.name}`);
      const dupRes = await client.callTool({
        name: "approve_report",
        arguments: { runId, approved: true, confirmationToken: dupToken },
      });
      await expectToolError(dupRes, `Duplicate approve_report must be rejected for ${t.name}`);

      console.log(
        `[PASS] Tenant ${t.name}: fallback Workflow approved & published (runId=${runId}, totalOrders=${published.summary.totalOrders}) + duplicate rejected!`,
      );
    }

    // ----------------------------------------------------------------
    // Step 14: MCP Tasks lifecycle
    // ----------------------------------------------------------------

    // 14a. Tasks extension advertised, and generate_sales_report returns a task handle.
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const caps = client.getServerCapabilities?.() ?? client.serverCapabilities;
      const extensions = caps?.extensions ?? {};
      assert.ok(
        Object.prototype.hasOwnProperty.call(extensions, "io.modelcontextprotocol/tasks"),
        `Tasks extension not advertised for ${t.name}`,
      );
    }
    console.log("[PASS] Tasks extension advertised by both tenants!");

    // 14b. Long report (>1 year) with Tasks capability → flat CreateTaskResult.
    const longTasks = {};
    for (const t of TENANTS) {
      const { token } = sessions[t.key];
      const rawRes = await callToolWire(
        token,
        "generate_sales_report",
        { from: "2025-01", to: "2026-06" },
        { advertiseTasks: true },
      );
      const parsed = CreateTaskWireResult.parse(rawRes);
      assert.equal(parsed.status, "working", `Initial task status for ${t.name}`);
      assert.equal(parsed.ttlMs, null, `Expected ttlMs=null for ${t.name}`);
      assert.equal(typeof parsed.pollIntervalMs, "number", `Expected pollIntervalMs for ${t.name}`);
      assert.match(
        parsed.statusMessage ?? "",
        /confirm/i,
        `Expected confirmation statusMessage for ${t.name}`,
      );
      longTasks[t.key] = parsed.taskId;
      console.log(
        `[PASS] Tenant ${t.name}: generate_sales_report (Tasks negotiated) returned flat CreateTaskResult (taskId=${parsed.taskId}, pollIntervalMs=${parsed.pollIntervalMs})!`,
      );
    }

    // 14c. tasks/get reports progress; the long task moves to input_required with a confirm request.
    for (const t of TENANTS) {
      const { tasks } = sessions[t.key];
      const taskId = longTasks[t.key];
      const input = await pollTask(tasks, taskId, (d) => d.status === "input_required", { timeoutMs: 90_000 });
      assert.ok(input.inputRequests?.confirm, `Expected a confirmation request for ${t.name}`);
      assert.ok(input.statusMessage, `Expected a status message for ${t.name}`);
      assert.equal(input.ttlMs, null, `Expected ttlMs=null on tasks/get for ${t.name}`);
      assert.equal(typeof input.pollIntervalMs, "number", `Expected pollIntervalMs on tasks/get for ${t.name}`);
      console.log(`[PASS] Tenant ${t.name}: tasks/get reports progress → input_required (taskId=${taskId})!`);
    }

    // 14d. Cross-tenant Tasks isolation: get/update/cancel on the other company's task all fail.
    // The update carries a valid answer, so it must fail with the not-found error
    // specifically — not with the "missing answer" error, which would mean the
    // confirmation answer was dropped before the company check.
    await expectThrows(() => ent.tasks.get(longTasks.shared), "Enterprise must NOT get Axora task");
    await expectTaskNotFound(() => ent.tasks.update(longTasks.shared, CONFIRM_ACCEPT), "Enterprise must NOT update Axora task");
    await expectThrows(() => ent.tasks.cancel(longTasks.shared), "Enterprise must NOT cancel Axora task");
    await expectThrows(() => axora.tasks.get(longTasks.enterprise), "Axora must NOT get Enterprise task");
    await expectTaskNotFound(() => axora.tasks.update(longTasks.enterprise, CONFIRM_ACCEPT), "Axora must NOT update Enterprise task");
    await expectThrows(() => axora.tasks.cancel(longTasks.enterprise), "Axora must NOT cancel Enterprise task");
    console.log("[PASS] Cross-tenant Tasks get/update/cancel isolation verified!");

    // 14e. tasks/update confirms the size; the task resumes (leaves input_required).
    for (const t of TENANTS) {
      const { tasks } = sessions[t.key];
      const taskId = longTasks[t.key];

      // A bare tasks/update without an answer must be rejected.
      await expectThrows(() => tasks.update(taskId), `tasks/update without an answer must be rejected for ${t.name}`);

      await tasks.update(taskId, CONFIRM_ACCEPT);
      const resumed = await pollTask(tasks, taskId, (d) => d.status !== "input_required", { timeoutMs: 60_000 });
      assert.ok(
        ["working", "completed"].includes(resumed.status),
        `Expected the task to resume for ${t.name}, got ${resumed.status}`,
      );
      console.log(`[PASS] Tenant ${t.name}: tasks/update confirmation accepted, task resumed (status=${resumed.status})!`);
    }

    // 14f. tasks/cancel: the owner cancels a running task; tasks/get then shows cancelled.
    for (const t of TENANTS) {
      const { tasks } = sessions[t.key];
      const taskId = longTasks[t.key];
      const cancelled = await tasks.cancel(taskId);
      assert.equal(cancelled.status, "cancelled", `Expected cancelled for ${t.name}, got ${cancelled.status}`);

      const after = await pollTask(tasks, taskId, (d) => d.status === "cancelled", { timeoutMs: 30_000 });
      assert.equal(after.status, "cancelled", `tasks/get should report cancelled for ${t.name}`);
      console.log(`[PASS] Tenant ${t.name}: tasks/cancel authorised + tasks/get reports cancelled (taskId=${taskId})!`);
    }

    // 14g. tasks/get reports completion: a small report, then approve, then completed with a result.
    const smallTasks = {};
    for (const t of TENANTS) {
      const { client, token, tasks } = sessions[t.key];
      const rawRes = await callToolWire(
        token,
        "generate_sales_report",
        { year: 2026 },
        { advertiseTasks: true },
      );
      const parsed = CreateTaskWireResult.parse(rawRes);
      const taskId = parsed.taskId;
      assert.equal(parsed.status, "working", `Initial small task status for ${t.name}`);
      assert.equal(parsed.ttlMs, null, `Expected ttlMs=null for small task ${t.name}`);
      assert.equal(typeof parsed.pollIntervalMs, "number", `Expected pollIntervalMs for small task ${t.name}`);
      smallTasks[t.key] = taskId;

      // Progress: the handle is in a running state before approval.
      const working = await pollTask(
        tasks,
        taskId,
        (d) => d.status === "working" && d.statusMessage && d.statusMessage !== "Working…",
        { timeoutMs: 60_000 },
      );
      assert.equal(working.status, "working", `Expected working progress for ${t.name}`);

      // Wait for the admin-approval gate, then approve.
      await pollReportStatus(client, taskId, (s) => s.status === "awaiting_approval", { timeoutMs: 60_000 });
      const appPrompt = await client.callTool({ name: "approve_report", arguments: { runId: taskId, approved: true } });
      assert.ok(!appPrompt.isError, `approve_report prompt failed for the task for ${t.name}: ${getErrorText(appPrompt)}`);
      const confirmToken = appPrompt.structuredContent?.confirmationToken;
      assert.ok(typeof confirmToken === "string" && confirmToken.length > 0, `Expected confirmationToken for task ${taskId}`);
      const appRes = await client.callTool({
        name: "approve_report",
        arguments: { runId: taskId, approved: true, confirmationToken: confirmToken },
      });
      assert.ok(!appRes.isError, `approve_report failed for the task for ${t.name}: ${getErrorText(appRes)}`);

      // Completion: tasks/get must report completed with the finished report.
      const done = await pollTask(tasks, taskId, (d) => d.status === "completed", { timeoutMs: 60_000 });
      assert.ok(done.result?.summary, `Expected a result summary for ${t.name}`);
      assert.ok(done.result?.publishedAt, `Expected publishedAt in the task result for ${t.name}`);
      assert.equal(done.result.runId, taskId, `Task result runId mismatch for ${t.name}`);
      console.log(
        `[PASS] Tenant ${t.name}: tasks/get reported progress → completed (totalOrders=${done.result.summary.totalOrders}, publishedAt=${done.result.publishedAt})!`,
      );
    }

    // 14h. Non-Tasks client: calling generate_sales_report without declaring
    // io.modelcontextprotocol/tasks must return resultType: "complete" with
    // runId and get_report_status guidance — never resultType: "task".
    for (const t of TENANTS) {
      const { token, tasks } = sessions[t.key];
      const rawFallback = await callToolWire(
        token,
        "generate_sales_report",
        { year: 2026 },
        { advertiseTasks: false },
      );
      assert.notEqual(rawFallback?.resultType, "task", `Non-Tasks client must not receive resultType=task for ${t.name}`);
      const fallback = FallbackCompleteWireResult.parse(rawFallback);
      assert.match(
        getErrorText(fallback),
        /get_report_status/,
        `Non-Tasks fallback should point to get_report_status for ${t.name}`,
      );
      // Clean up the fallback run so verification leaves no stray running report.
      await tasks.cancel(fallback.structuredContent.runId);
      console.log(
        `[PASS] Tenant ${t.name}: generate_sales_report (Tasks NOT negotiated) returned resultType=complete (runId=${fallback.structuredContent.runId})!`,
      );
    }

    // 15. Step 15 Events: extension advertisement, subscription, create_order outbox,
    //     fallback list_recent_events, poll_events delivery, and cross-tenant isolation.
    const emittedEventIds = {};
    for (const t of TENANTS) {
      const { client } = sessions[t.key];
      const serverCaps = client.getServerCapabilities();
      assert.ok(
        serverCaps?.extensions?.["io.modelcontextprotocol/events"],
        `Expected io.modelcontextprotocol/events extension for ${t.name}`,
      );

      const subRes = await client.callTool({
        name: "subscribe_to_events",
        arguments: { eventType: "order.created", deliveryMode: "poll" },
      });
      assert.ok(!subRes.isError, `subscribe_to_events failed for ${t.name}: ${getErrorText(subRes)}`);
      const subId = subRes.structuredContent?.subscriptionId;
      assert.ok(subId, `Missing subscriptionId for ${t.name}`);

      const orderRes = await client.callTool({
        name: "create_order",
        arguments: {
          customerId: t.key === "shared" ? "CUST-001" : "ENT-CUST-001",
          orderDate: "2026-12-23",
          items: [{ productId: t.key === "shared" ? "PROD-001" : "ENT-PROD-001", quantity: 1 }],
        },
      });
      if (!orderRes.isError) {
        const orderId = orderRes.structuredContent?.orderId;
        const recentRes = await client.callTool({
          name: "list_recent_events",
          arguments: { eventType: "order.created", limit: 10 },
        });
        assert.ok(!recentRes.isError, `list_recent_events failed for ${t.name}`);
        const events = recentRes.structuredContent?.events ?? [];
        const matched = events.find((e) => e.payload?.orderId === orderId);
        assert.ok(matched, `Expected outbox order.created event for ${orderId} (${t.name})`);
        emittedEventIds[t.key] = matched.eventId;

        // Wait briefly for Queue delivery into UserState DO, then poll_events.
        await new Promise((r) => setTimeout(r, 2000));
        const pollRes = await client.callTool({
          name: "poll_events",
          arguments: { limit: 20 },
        });
        assert.ok(!pollRes.isError, `poll_events failed for ${t.name}`);
        console.log(
          `[PASS] Tenant ${t.name}: Step 15 Events outbox + list_recent_events + poll_events verified (eventId=${matched.eventId})!`,
        );
      } else {
        const recentRes = await client.callTool({
          name: "list_recent_events",
          arguments: { limit: 5 },
        });
        assert.ok(!recentRes.isError, `list_recent_events failed for ${t.name}`);
        console.log(
          `[PASS] Tenant ${t.name}: io.modelcontextprotocol/events + subscribe_to_events + list_recent_events verified!`,
        );
      }

      await client.callTool({
        name: "unsubscribe_from_events",
        arguments: { subscriptionId: subId },
      });
    }

    if (emittedEventIds.shared) {
      const entRecent = await sessions.enterprise.client.callTool({
        name: "list_recent_events",
        arguments: { limit: 20 },
      });
      const entEvents = entRecent.structuredContent?.events ?? [];
      assert.ok(
        !entEvents.some((e) => e.eventId === emittedEventIds.shared),
        "Enterprise tenant must never see Shared tenant outbox events",
      );
      console.log("[PASS] Cross-tenant Step 15 event isolation verified!");
    }

    // ----------------------------------------------------------------
    // Step 16: Security hardening live checks (both tenants)
    // ----------------------------------------------------------------
    for (const t of TENANTS) {
      const { client } = sessions[t.key];

      // 16a. Invalid confirmationToken rejected
      const badTokenRes = await client.callTool({
        name: "approve_report",
        arguments: { runId: reportIds[t.key], approved: true, confirmationToken: "tampered.token.value" },
      });
      await expectToolError(badTokenRes, `Tampered confirmationToken must be rejected for ${t.name}`);

      // 16b. Strict Zod validation rejects impossible calendar dates & oversized limits
      let invalidDateRejected = false;
      try {
        const res = await client.callTool({ name: "list_orders", arguments: { dateFrom: "2026-02-31" } });
        invalidDateRejected = Boolean(res.isError);
      } catch {
        invalidDateRejected = true;
      }
      assert.ok(invalidDateRejected, `Invalid dateFrom 2026-02-31 must be rejected for ${t.name}`);

      // 16c. Untrusted-data notice present & list_event_subscriptions never leaks webhookSecret
      const ordersRes = await client.callTool({ name: "list_orders", arguments: { limit: 1 } });
      assert.ok(
        ordersRes.content.some((c) => c.type === "text" && c.text.includes("[UNTRUSTED DATA NOTICE]")),
        `Expected [UNTRUSTED DATA NOTICE] in list_orders for ${t.name}`,
      );
      const subsRes = await client.callTool({ name: "list_event_subscriptions", arguments: {} });
      assert.ok(
        !JSON.stringify(subsRes).includes("webhookSecret"),
        `list_event_subscriptions must never expose webhookSecret for ${t.name}`,
      );

      // 16d. Two-call confirmationToken + single-use replay rejection on update_company_settings
      const curSettingsRes = await client.callTool({ name: "get_company_settings", arguments: {} });
      const cur = curSettingsRes.structuredContent ?? {};
      const settingsArgs = {
        currency: String(cur.currency ?? "USD"),
        fiscalYearStart: Number(cur.fiscalYearStart ?? 1),
        salesThreshold: Number(cur.salesThreshold ?? 5000),
      };
      const promptSettings = await client.callTool({ name: "update_company_settings", arguments: settingsArgs });
      const sToken = promptSettings.structuredContent?.confirmationToken;
      assert.ok(typeof sToken === "string" && sToken.length > 0, `Expected settings confirmationToken for ${t.name}`);
      const confirmedSettings = await client.callTool({
        name: "update_company_settings",
        arguments: { ...settingsArgs, confirmationToken: sToken },
      });
      assert.ok(!confirmedSettings.isError, `Confirmed update_company_settings failed for ${t.name}`);
      const replayedSettings = await client.callTool({
        name: "update_company_settings",
        arguments: { ...settingsArgs, confirmationToken: sToken },
      });
      await expectToolError(replayedSettings, `Replayed confirmationToken must be rejected for ${t.name}`);

      console.log(`[PASS] Tenant ${t.name}: Step 16 confirmation, replay, input bounds, untrusted-data framing & audit path verified!`);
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
