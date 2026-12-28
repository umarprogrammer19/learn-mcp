import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import { createProtectedMcpHandler } from "../src/index";
import { runCreateOrder, type SqlQueryExecutor } from "../src/sales-queries";
import { createServer } from "../src/server";
import { tenantUserObjectName } from "../src/tenant";
import { DRAFT_IDLE_TTL_MS, WRITE_LIMIT_MAX, getUserStateStub } from "../src/user-state";
import { signTestAccessToken } from "./auth-helpers";

const ORG_A = "org-do-alpha";
const ORG_B = "org-do-beta";
const USER_1 = "user-do-1";
const USER_2 = "user-do-2";

interface StoredOrder {
  order_id: string;
  org_id: string;
  customer_id: string;
  order_date: string;
  idempotency_key: string | null;
  items: Array<{ line_no: number; product_id: string; quantity: number; unit_price: string }>;
}

function createFakeCatalogExecutor() {
  const orders: StoredOrder[] = [];
  let seq = 0;

  const execute: SqlQueryExecutor = async (sql, params = []) => {
    if (sql.includes("FROM public.customers")) {
      const [orgId, customerId] = params.map(String);
      if (customerId === "CUST-001") {
        return [{ customer_id: "CUST-001", name: `Customer (${orgId})` }];
      }
      return [];
    }
    if (sql.includes("FROM public.products")) {
      const productIds = Array.isArray(params[1])
        ? params[1].map(String)
        : [String(params[1] ?? "")];
      const catalog: Record<string, { name: string; price: string }> = {
        "PROD-001": { name: "Cold-Chain Sensor", price: "120.00" },
        "PROD-002": { name: "Barcode Scanner", price: "85.50" },
      };
      return productIds
        .filter((id) => catalog[id])
        .map((id) => ({
          product_id: id,
          name: catalog[id]!.name,
          catalog_price: catalog[id]!.price,
        }));
    }
    if (sql.includes("FROM public.orders") && sql.includes("idempotency_key = $2")) {
      const [orgId, key] = params.map(String);
      const found = orders.find((o) => o.org_id === orgId && o.idempotency_key === key);
      return found ? [{ order_id: found.order_id, customer_id: found.customer_id, order_date: found.order_date }] : [];
    }
    if (sql.includes("FROM public.order_items oi")) {
      const [orgId, orderId] = params.map(String);
      const found = orders.find((o) => o.org_id === orgId && o.order_id === orderId);
      if (!found) return [];
      return found.items.map((it) => ({
        ...it,
        product_name: it.product_id === "PROD-001" ? "Cold-Chain Sensor" : "Barcode Scanner",
      }));
    }
    if (sql.includes("INSERT INTO public.orders")) {
      const [orgId, orderId, customerId, orderDate, idempotencyKey] = params;
      if (
        idempotencyKey &&
        orders.some((o) => o.org_id === orgId && o.idempotency_key === idempotencyKey)
      ) {
        throw new Error("duplicate key value violates unique constraint orders_org_id_idempotency_key_uidx");
      }
      seq += 1;
      orders.push({
        order_id: String(orderId),
        org_id: String(orgId),
        customer_id: String(customerId),
        order_date: String(orderDate),
        idempotency_key: idempotencyKey ? String(idempotencyKey) : null,
        items: [],
      });
      return [];
    }
    if (sql.includes("INSERT INTO public.order_items")) {
      const [orgId, orderId, lineNo, productId, quantity, unitPrice] = params;
      const found = orders.find((o) => o.org_id === orgId && o.order_id === orderId);
      found?.items.push({
        line_no: Number(lineNo),
        product_id: String(productId),
        quantity: Number(quantity),
        unit_price: String(unitPrice),
      });
      return [];
    }
    if (sql.includes("FROM public.company_settings")) {
      return [{ currency: "USD", fiscal_year_start: 1, sales_threshold: "10000.00" }];
    }
    if (sql.includes("FROM public.company_playbooks")) {
      return [];
    }
    if (sql.includes("INSERT INTO public.company_settings") || sql.includes("INSERT INTO public.company_playbooks")) {
      return [{ currency: "USD", fiscal_year_start: 1, sales_threshold: "10000.00", sales_targets: "t", product_terms: "p", sign_off_steps: "s", updated_at: "2026-12-16" }];
    }
    if (sql.includes("INSERT INTO public.policy_documents")) {
      return [];
    }
    return [];
  };

  return { execute, orders, getInsertCount: () => seq };
}

async function seedDoFixtures() {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
    ).bind(USER_1, "DO User 1", "do-user-1@example.com"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
    ).bind(USER_2, "DO User 2", "do-user-2@example.com"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, datetime('now'))`,
    ).bind(ORG_A, "DO Org A", "do-org-a"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, datetime('now'))`,
    ).bind(ORG_B, "DO Org B", "do-org-b"),
    env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'admin', datetime('now'))`,
    ).bind("mem-do-a-1", ORG_A, USER_1),
    env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'admin', datetime('now'))`,
    ).bind("mem-do-a-2", ORG_A, USER_2),
    env.DB.prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'admin', datetime('now'))`,
    ).bind("mem-do-b-1", ORG_B, USER_1),
    env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
       VALUES (?, 'shared', 'HYPERDRIVE', 'active', datetime('now'), datetime('now'))`,
    ).bind(ORG_A),
    env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
       VALUES (?, 'shared', 'HYPERDRIVE', 'active', datetime('now'), datetime('now'))`,
    ).bind(ORG_B),
  ]);
}

async function connectAs(
  sub: string,
  orgId: string,
  queryExecutor: SqlQueryExecutor,
  now?: () => number,
) {
  const token = await signTestAccessToken({ sub, orgId });
  const client = new Client(
    { name: "do-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const testHandler = createMcpHandler(
    () =>
      createServer(() => undefined, {
        queryExecutor,
        embedder: async (texts) => texts.map(() => new Array(1024).fill(0.01)),
        now,
      }),
    { route: "/mcp", legacy: "reject" },
  );
  const protectedHandler = createProtectedMcpHandler(
    createAuth(env),
    getAuthBaseURL(env),
    getMcpResource(env),
    (req, authInfo) => testHandler.fetch(req, { authInfo }),
  );
  const transport = new StreamableHTTPClientTransport(new URL("https://example.com/mcp"), {
    fetch: (input, init) => {
      const req = new Request(input, init);
      req.headers.set("Authorization", `Bearer ${token}`);
      return protectedHandler(req);
    },
  });
  await client.connect(transport);
  return client;
}

describe("Step 11: UserState SQLite Durable Object", () => {
  beforeAll(async () => {
    await seedDoFixtures();
  });

  it("isolates UserState by verified orgId and userId across organizations and users", async () => {
    expect(tenantUserObjectName({ orgId: ORG_A, userId: USER_1 })).toBe(`org:${ORG_A}:user:${USER_1}`);
    expect(tenantUserObjectName({ orgId: ORG_B, userId: USER_1 })).toBe(`org:${ORG_B}:user:${USER_1}`);

    const { execute } = createFakeCatalogExecutor();
    const orgAUser1 = await connectAs(USER_1, ORG_A, execute);
    const orgBUser1 = await connectAs(USER_1, ORG_B, execute);
    const orgAUser2 = await connectAs(USER_2, ORG_A, execute);

    try {
      await orgAUser1.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 3 },
      });

      const viewA1 = await orgAUser1.callTool({ name: "view_draft", arguments: {} });
      const viewB1 = await orgBUser1.callTool({ name: "view_draft", arguments: {} });
      const viewA2 = await orgAUser2.callTool({ name: "view_draft", arguments: {} });

      expect((viewA1.structuredContent as { hasDraft: boolean }).hasDraft).toBe(true);
      expect((viewB1.structuredContent as { hasDraft: boolean }).hasDraft).toBe(false);
      expect((viewA2.structuredContent as { hasDraft: boolean }).hasDraft).toBe(false);
    } finally {
      await Promise.all([orgAUser1.close(), orgBUser1.close(), orgAUser2.close()]);
    }
  });

  it("supports draft add/update/view/clear/submit lifecycle, validates inputs, and handles idempotent retry after crash", async () => {
    const db = createFakeCatalogExecutor();
    const client = await connectAs(USER_2, ORG_A, db.execute);

    try {
      // Invalid customer, product, and quantity rejected
      const badCust = await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "NO-SUCH-CUST", productId: "PROD-001", quantity: 1 },
      });
      expect(badCust.isError).toBe(true);

      const badProd = await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "NO-SUCH-PROD", quantity: 1 },
      });
      expect(badProd.isError).toBe(true);

      const badQty = await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 0 },
      });
      expect(badQty.isError).toBe(true);

      // Build and update draft across calls
      await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 2 },
      });
      await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 5 },
      });
      await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "PROD-002", quantity: 1 },
      });

      const viewed = await client.callTool({ name: "view_draft", arguments: {} });
      const draft = (viewed.structuredContent as { draft: { draftId: string; items: Array<{ productId: string; quantity: number }> } }).draft;
      expect(draft.items).toEqual([
        { productId: "PROD-001", quantity: 5 },
        { productId: "PROD-002", quantity: 1 },
      ]);

      // Simulate crash: Neon order persisted with draft.draftId BEFORE DO cleared the draft
      const persisted = await runCreateOrder(
        db.execute,
        ORG_A,
        { customerId: "CUST-001", items: draft.items },
        draft.draftId,
      );
      expect(db.getInsertCount()).toBe(1);

      // Retry submit_draft: must NOT insert a second order, must return original orderId and clear draft
      const retried = await client.callTool({ name: "submit_draft", arguments: {} });
      expect(retried.isError).not.toBe(true);
      const retriedOrder = retried.structuredContent as { orderId: string; idempotentReplay?: boolean };
      expect(retriedOrder.orderId).toBe(persisted.orderId);
      expect(retriedOrder.idempotentReplay).toBe(true);
      expect(db.getInsertCount()).toBe(1);

      const afterSubmit = await client.callTool({ name: "view_draft", arguments: {} });
      expect((afterSubmit.structuredContent as { hasDraft: boolean }).hasDraft).toBe(false);

      // Clear draft lifecycle
      await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 1 },
      });
      const clearPrompt = await client.callTool({ name: "clear_draft", arguments: {} });
      const clearToken = (clearPrompt.structuredContent as { confirmationToken: string })
        .confirmationToken;
      const cleared = await client.callTool({
        name: "clear_draft",
        arguments: { confirmationToken: clearToken },
      });
      expect((cleared.structuredContent as { cleared: boolean }).cleared).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("enforces atomic 20/min write rate limit under true concurrency, recovers after 60s, and leaves read tools unaffected", async () => {
    const stub = getUserStateStub(env, { orgId: ORG_B, userId: "rate-limit-concurrent-user" });
    const t0 = 1_700_000_000_000;

    // 25 truly simultaneous calls at the exact same timestamp
    const results = await Promise.all(
      Array.from({ length: 25 }, () => stub.checkAndRecordWrite(t0)),
    );
    const allowed = results.filter((r) => r.allowed);
    const rejected = results.filter((r) => !r.allowed);

    expect(allowed).toHaveLength(WRITE_LIMIT_MAX);
    expect(rejected).toHaveLength(5);
    expect(rejected[0]?.retryAfterSeconds).toBe(60);

    // After 60_001 ms, rolling window expires and writes succeed again
    const recovered = await stub.checkAndRecordWrite(t0 + 60_001);
    expect(recovered.allowed).toBe(true);
    expect(recovered.count).toBe(1);
  });

  it("applies write rate limit consistently across every write tool while keeping read-only tools unaffected", async () => {
    const db = createFakeCatalogExecutor();
    let nowMs = 1_800_000_000_000;
    const writeUser = "write-coverage-user";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
      ).bind(writeUser, "Write Coverage", "write-coverage@example.com"),
      env.DB.prepare(
        `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?, ?, ?, 'admin', datetime('now'))`,
      ).bind("mem-write-cov", ORG_B, writeUser),
    ]);

    const client = await connectAs(writeUser, ORG_B, db.execute, () => nowMs);
    try {
      // Exhaust 20 write calls using add_to_draft
      for (let i = 0; i < WRITE_LIMIT_MAX; i += 1) {
        const res = await client.callTool({
          name: "add_to_draft",
          arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 1 },
        });
        expect(res.isError).not.toBe(true);
      }

      // Every write tool must now be rate-limited
      const writeCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
        { name: "create_order", arguments: { customerId: "CUST-001", items: [{ productId: "PROD-001", quantity: 1 }] } },
        { name: "add_to_draft", arguments: { customerId: "CUST-001", productId: "PROD-001", quantity: 1 } },
        { name: "clear_draft", arguments: {} },
        { name: "submit_draft", arguments: {} },
        { name: "add_policy_document", arguments: { documentId: "doc-1", title: "Test Policy", content: "1. Standard policy rule for testing rate limits." } },
        { name: "update_company_settings", arguments: { currency: "USD", fiscalYearStart: 1, salesThreshold: 5000 } },
        { name: "update_company_playbook", arguments: { salesTargets: "t", productTerms: "p", signOffSteps: "s" } },
        { name: "invite_member", arguments: { email: "new-member@example.com", role: "member" } },
        { name: "remove_member", arguments: { memberUserId: "non-existent" } },
      ];

      for (const call of writeCalls) {
        const res = await client.callTool(call);
        expect(res.isError, `Expected ${call.name} to be rate-limited`).toBe(true);
        expect(JSON.stringify(res.content)).toContain("Rate limit exceeded");
      }

      // Read-only tools remain unaffected
      const view = await client.callTool({ name: "view_draft", arguments: {} });
      expect(view.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  });

  it("cleans up drafts idle for 24 hours via alarm logic, preserves active drafts, and handles repeated cleanups safely", async () => {
    const stub = getUserStateStub(env, { orgId: ORG_A, userId: "alarm-cleanup-user" });
    const t0 = 1_900_000_000_000;

    // Empty object cleanup is a safe no-op
    expect(await stub.runCleanupIfIdle(t0)).toMatchObject({
      cleaned: false,
      serviceIdentity: { actor: "system:user-state-cleanup", scope: "draft:cleanup" },
    });

    await stub.upsertDraftItem({
      customerId: "CUST-001",
      productId: "PROD-001",
      quantity: 2,
      nowMs: t0,
    });

    // Active draft (< 24h) is preserved and alarm rescheduled
    const activeCheck = await stub.runCleanupIfIdle(t0 + DRAFT_IDLE_TTL_MS - 1_000);
    expect(activeCheck).toMatchObject({
      cleaned: false,
      rescheduledTo: t0 + DRAFT_IDLE_TTL_MS,
      serviceIdentity: { actor: "system:user-state-cleanup", scope: "draft:cleanup" },
    });
    expect(await stub.getDraft()).not.toBeNull();

    // Idle >= 24h is cleaned up
    const expiredCheck = await stub.runCleanupIfIdle(t0 + DRAFT_IDLE_TTL_MS);
    expect(expiredCheck).toMatchObject({
      cleaned: true,
      serviceIdentity: { actor: "system:user-state-cleanup", scope: "draft:cleanup" },
    });
    expect(await stub.getDraft()).toBeNull();

    // Repeated cleanup is safe and new drafts can be scheduled again afterward
    expect(await stub.runCleanupIfIdle(t0 + DRAFT_IDLE_TTL_MS + 5_000)).toMatchObject({
      cleaned: false,
      serviceIdentity: { actor: "system:user-state-cleanup", scope: "draft:cleanup" },
    });
    await stub.upsertDraftItem({
      customerId: "CUST-001",
      productId: "PROD-002",
      quantity: 1,
      nowMs: t0 + DRAFT_IDLE_TTL_MS + 10_000,
    });
    expect((await stub.getDraft())?.items[0]?.productId).toBe("PROD-002");

    // clearDraft cancels any scheduled alarm and removes the draft
    expect(await stub.clearDraft()).toMatchObject({ cleared: true });
    expect(await stub.getDraft()).toBeNull();
  });

  it("invokes actual UserState.alarm() to preserve active drafts, reschedule alarms, clean expired drafts, and isolate users", async () => {
    const alarmUser = getUserStateStub(env, { orgId: ORG_A, userId: "real-alarm-user-1" });
    const otherUser = getUserStateStub(env, { orgId: ORG_B, userId: "real-alarm-user-1" });

    await otherUser.upsertDraftItem({
      customerId: "CUST-001",
      productId: "PROD-001",
      quantity: 1,
    });

    // 1. Active draft: actual alarm() preserves draft and reschedules alarm
    await alarmUser.upsertDraftItem({
      customerId: "CUST-001",
      productId: "PROD-001",
      quantity: 2,
    });
    const ranActive = await runDurableObjectAlarm(alarmUser as unknown as Parameters<typeof runDurableObjectAlarm>[0]);
    expect(ranActive).toBe(true);
    expect(await alarmUser.getDraft()).not.toBeNull();
    const rescheduledAlarm = await runInDurableObject(alarmUser, (_inst, state) => state.storage.getAlarm());
    expect(rescheduledAlarm).not.toBeNull();
    expect(rescheduledAlarm!).toBeGreaterThan(Date.now());

    // 2. Expired draft: actual alarm() deletes expired draft while leaving otherUser untouched
    await alarmUser.upsertDraftItem({
      customerId: "CUST-001",
      productId: "PROD-002",
      quantity: 1,
      nowMs: Date.now() - DRAFT_IDLE_TTL_MS - 5_000,
    });
    const ranExpired = await runDurableObjectAlarm(alarmUser as unknown as Parameters<typeof runDurableObjectAlarm>[0]);
    expect(ranExpired).toBe(true);
    expect(await alarmUser.getDraft()).toBeNull();
    expect(await otherUser.getDraft()).not.toBeNull();
  });
});
