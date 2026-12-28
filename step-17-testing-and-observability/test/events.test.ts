import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import type { HyperdriveEnv, TenantClientFactory } from "../src/db";
import {
  EVENTS_EXTENSION_ID,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_RECENT_RESOURCE_URI,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  EventValidationError,
  handleEventsBatch,
  handleEventsDlqBatch,
  insertOrderEventsInTx,
  listRecentEvents,
  signWebhookPayload,
  validateWebhookUrl,
  type EventQueueMessage,
} from "../src/events";
import { createProtectedMcpHandler } from "../src/index";
import { runCreateOrder, type SqlQueryExecutor } from "../src/sales-queries";
import { createServer } from "../src/server";
import { getUserStateStub } from "../src/user-state";
import { signTestAccessToken } from "./auth-helpers";
import { seedAuthUser } from "./helpers/report-harness";

const ORG_A = "org-evt-a";
const ORG_B = "org-evt-b";
const USER_A = "user-evt-a";
const USER_A_REMOVED = "user-evt-a-removed";
const USER_B = "user-evt-b";

async function seedEventOrgs() {
  await seedAuthUser({
    orgId: ORG_A,
    name: "Events Org A",
    slug: "org-evt-a",
    tier: "shared",
    userId: USER_A,
    email: "evt-a@example.test",
    role: "admin",
  });
  await seedAuthUser({
    orgId: ORG_A,
    name: "Events Org A",
    slug: "org-evt-a",
    tier: "shared",
    userId: USER_A_REMOVED,
    email: "evt-a-removed@example.test",
    role: "member",
  });
  await seedAuthUser({
    orgId: ORG_B,
    name: "Events Org B",
    slug: "org-evt-b",
    tier: "shared",
    userId: USER_B,
    email: "evt-b@example.test",
    role: "admin",
  });
}

interface OutboxMemoryRow {
  event_id: string;
  org_id: string;
  event_type: string;
  payload: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  published_at: string | null;
}

function createFakeOutboxDb(options?: {
  salesThreshold?: string;
  priorMonthlyTotal?: string;
}) {
  const outbox = new Map<string, OutboxMemoryRow>();
  const threshold = options?.salesThreshold ?? "10000.00";
  let runningMonthlyTotal = Number(options?.priorMonthlyTotal ?? "0");
  let committed = true;
  let pendingOutbox: OutboxMemoryRow[] = [];

  const clientFactory = (() => {
    const fakeClient = {
      connect: async () => {},
      end: async () => {},
      query: async (sql: string, params: unknown[] = []) => {
        const normalized = sql.replace(/\s+/g, " ").trim();
        if (normalized === "BEGIN") {
          committed = false;
          pendingOutbox = [];
          return { rows: [] };
        }
        if (normalized === "COMMIT") {
          committed = true;
          for (const row of pendingOutbox) {
            outbox.set(row.event_id, row);
          }
          pendingOutbox = [];
          return { rows: [] };
        }
        if (normalized === "ROLLBACK") {
          committed = false;
          pendingOutbox = [];
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT set_config")) {
          return { rows: [] };
        }
        if (normalized.startsWith("INSERT INTO public.event_outbox")) {
          const [eventId, orgId, payloadJson] = params as [string, string, string];
          const parsed = JSON.parse(payloadJson) as { eventType: string };
          const row: OutboxMemoryRow = {
            event_id: eventId,
            org_id: orgId,
            event_type: parsed.eventType,
            payload: payloadJson,
            status: "pending",
            attempts: 0,
            last_error: null,
            created_at: new Date().toISOString(),
            published_at: null,
          };
          if (committed) {
            outbox.set(eventId, row);
          } else {
            pendingOutbox.push(row);
          }
          return { rows: [] };
        }
        if (normalized.includes("FROM public.event_outbox") && normalized.includes("AND event_id = $2")) {
          const [orgId, eventId] = params as [string, string];
          const row = outbox.get(eventId);
          return { rows: row && row.org_id === orgId ? [row] : [] };
        }
        if (normalized.includes("FROM public.event_outbox")) {
          const orgId = String(params[0]);
          const rows = [...outbox.values()].filter((r) => r.org_id === orgId);
          return { rows };
        }
        if (normalized.startsWith("UPDATE public.event_outbox SET status = 'published'")) {
          const [orgId, eventId] = params as [string, string];
          const row = outbox.get(eventId);
          if (row && row.org_id === orgId) {
            row.status = "published";
            row.attempts += 1;
            row.last_error = null;
            row.published_at = new Date().toISOString();
          }
          return { rows: [] };
        }
        if (normalized.startsWith("UPDATE public.event_outbox SET status = 'failed'")) {
          const [orgId, eventId] = params as [string, string];
          const row = outbox.get(eventId);
          if (row && row.org_id === orgId) {
            row.status = "failed";
            row.last_error = row.last_error ?? "Moved to dead-letter queue after max retries.";
          }
          return { rows: [] };
        }
        if (normalized.startsWith("UPDATE public.event_outbox SET attempts = attempts + 1")) {
          const [orgId, eventId, errMsg] = params as [string, string, string];
          const row = outbox.get(eventId);
          if (row && row.org_id === orgId) {
            row.attempts += 1;
            row.last_error = errMsg;
          }
          return { rows: [] };
        }
        if (normalized.includes("COALESCE(SUM(oi.quantity * oi.unit_price), 0)")) {
          return { rows: [{ monthly_total: runningMonthlyTotal.toFixed(2) }] };
        }
        if (normalized.includes("FROM public.company_settings")) {
          return { rows: [{ sales_threshold: threshold }] };
        }
        return { rows: [] };
      },
    };
    return fakeClient as unknown as ReturnType<TenantClientFactory>;
  }) as TenantClientFactory;

  const addMonthlySales = (amount: number) => {
    runningMonthlyTotal += amount;
  };

  return { outbox, clientFactory, addMonthlySales };
}

function createFakeQueueMessage(body: EventQueueMessage) {
  let acked = false;
  let retried = false;
  return {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts: 1,
    ack: () => {
      acked = true;
    },
    retry: () => {
      retried = true;
    },
    get acked() {
      return acked;
    },
    get retried() {
      return retried;
    },
  };
}

async function connectEventsClient(userId: string, orgId: string, queryExecutor?: SqlQueryExecutor) {
  const auth = createAuth(env);
  const protectedHandler = createProtectedMcpHandler(
    auth,
    getAuthBaseURL(env),
    getMcpResource(env),
    (req, authInfo) =>
      createMcpHandler(() => createServer(() => undefined, { queryExecutor }), {
        route: "/mcp",
        legacy: "reject",
      }).fetch(req, { authInfo }),
  );

  const token = await signTestAccessToken({
    sub: userId,
    orgId,
  });

  const client = new Client(
    { name: "events-test-client", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } },
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(getMcpResource(env)), {
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set("Authorization", `Bearer ${token}`);
      if (!request.headers.has("Host")) {
        request.headers.set("Host", new URL(getMcpResource(env)).host);
      }
      return protectedHandler(request);
    },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await transport.close();
    },
  };
}

describe("Step 15: MCP Events, Transactional Outbox, Delivery & Isolation", () => {
  it("validates webhook URLs against SSRF rules", () => {
    expect(validateWebhookUrl("https://hooks.example.com/mcp-events").hostname).toBe(
      "hooks.example.com",
    );
    expect(() => validateWebhookUrl("http://hooks.example.com/events")).toThrow(EventValidationError);
    expect(() => validateWebhookUrl("https://localhost/events")).toThrow(EventValidationError);
    expect(() => validateWebhookUrl("https://127.0.0.1/events")).toThrow(EventValidationError);
    expect(() => validateWebhookUrl("https://10.0.0.5/events")).toThrow(EventValidationError);
    expect(() => validateWebhookUrl("https://169.254.169.254/latest/meta-data")).toThrow(
      EventValidationError,
    );
    expect(() => validateWebhookUrl("https://192.168.1.10/events")).toThrow(EventValidationError);
    expect(() => validateWebhookUrl("https://user:pass@hooks.example.com/events")).toThrow(
      EventValidationError,
    );
  });

  it("writes order.created and sales.threshold_reached in the same order transaction, and skips on rollback", async () => {
    const outboxRows: Array<{ eventId: string; orgId: string; eventType: string; payload: string }> =
      [];
    let monthlyTotal = "12500.00";
    let failInsert = false;

    const execute: SqlQueryExecutor = async (sql, params = []) => {
      if (sql.includes("FROM public.customers")) {
        return [{ customer_id: "CUST-1", name: "Acme Retail" }];
      }
      if (sql.includes("FROM public.products")) {
        return [{ product_id: "PROD-1", name: "Widget Pro", catalog_price: "5000.00" }];
      }
      if (sql.includes("INSERT INTO public.orders")) {
        if (failInsert) throw new Error("Simulated order insert failure");
        return [];
      }
      if (sql.includes("INSERT INTO public.order_items")) {
        return [];
      }
      if (sql.includes("INSERT INTO public.event_outbox")) {
        const [eventId, orgId, payloadJson] = params as [string, string, string];
        const parsed = JSON.parse(payloadJson) as { eventType: string };
        outboxRows.push({ eventId, orgId, eventType: parsed.eventType, payload: payloadJson });
        return [];
      }
      if (sql.includes("COALESCE(SUM(oi.quantity * oi.unit_price), 0)")) {
        return [{ monthly_total: monthlyTotal }];
      }
      if (sql.includes("FROM public.company_settings")) {
        return [{ sales_threshold: "10000.00" }];
      }
      return [];
    };

    const created = await runCreateOrder(
      execute,
      ORG_A,
      {
        customerId: "CUST-1",
        orderDate: "2026-12-23",
        items: [{ productId: "PROD-1", quantity: 3 }],
      },
      undefined,
      {
        onOrderCreated: async (txExecute, order) => {
          await insertOrderEventsInTx(txExecute, ORG_A, order);
        },
      },
    );

    expect(created.totalAmount).toBe("15000.00");
    expect(outboxRows.map((r) => r.eventType)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    const orderEventPayload = JSON.parse(outboxRows[0]!.payload) as Record<string, unknown>;
    expect(orderEventPayload.orderId).toBe(created.orderId);
    expect(orderEventPayload.customerName).toBe("Acme Retail");
    expect(orderEventPayload.phone).toBeUndefined();

    // If order creation fails before commit, no outbox rows are emitted.
    outboxRows.length = 0;
    failInsert = true;
    await expect(
      runCreateOrder(
        execute,
        ORG_A,
        {
          customerId: "CUST-1",
          orderDate: "2026-12-23",
          items: [{ productId: "PROD-1", quantity: 1 }],
        },
        undefined,
        {
          onOrderCreated: async (txExecute, order) => {
            await insertOrderEventsInTx(txExecute, ORG_A, order);
          },
        },
      ),
    ).rejects.toThrow("Simulated order insert failure");
    expect(outboxRows).toHaveLength(0);
  });

  it("delivers poll/push/webhook events, deduplicates retries and monthly thresholds, and isolates tenants & removed members", async () => {
    await seedEventOrgs();
    const { outbox, clientFactory } = createFakeOutboxDb({
      salesThreshold: "10000.00",
      priorMonthlyTotal: "12000.00",
    });

    const stubA = getUserStateStub(env, { orgId: ORG_A, userId: USER_A });
    const stubRemoved = getUserStateStub(env, { orgId: ORG_A, userId: USER_A_REMOVED });
    const stubB = getUserStateStub(env, { orgId: ORG_B, userId: USER_B });
    await stubA.clearAllEventSubscriptions();
    await stubRemoved.clearAllEventSubscriptions();
    await stubB.clearAllEventSubscriptions();

    const subPollA = await stubA.subscribeEvents({
      eventType: "order.created",
      deliveryMode: "poll",
    });
    const subPushThresholdA = await stubA.subscribeEvents({
      eventType: "sales.threshold_reached",
      deliveryMode: "push",
    });
    const subWebhookA = await stubA.subscribeEvents({
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.com/org-a",
    });
    // Removed member & Org B also subscribe; neither should receive Org A events once removed/isolated.
    await stubRemoved.subscribeEvents({ eventType: "order.created", deliveryMode: "poll" });
    await stubB.subscribeEvents({ eventType: "order.created", deliveryMode: "poll" });

    // Remove USER_A_REMOVED from ORG_A before delivery runs.
    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
      .bind(ORG_A, USER_A_REMOVED)
      .run();

    const orderEvtId = `evt_${crypto.randomUUID()}`;
    const thresholdEvtId1 = `evt_${crypto.randomUUID()}`;
    const thresholdEvtId2 = `evt_${crypto.randomUUID()}`;

    outbox.set(orderEvtId, {
      event_id: orderEvtId,
      org_id: ORG_A,
      event_type: "order.created",
      payload: JSON.stringify({
        eventId: orderEvtId,
        eventType: "order.created",
        orgId: ORG_A,
        occurredAt: new Date().toISOString(),
        orderId: "ORD-20261223-1",
        orderDate: "2026-12-23",
        totalAmount: "1500.00",
        lineCount: 1,
        totalUnits: 3,
        customerId: "CUST-1",
        customerName: "Acme",
        suggestedAction: "Call show_orders_table",
      }),
      status: "pending",
      attempts: 0,
      last_error: null,
      created_at: new Date().toISOString(),
      published_at: null,
    });

    outbox.set(thresholdEvtId1, {
      event_id: thresholdEvtId1,
      org_id: ORG_A,
      event_type: "sales.threshold_reached",
      payload: JSON.stringify({
        eventId: thresholdEvtId1,
        eventType: "sales.threshold_reached",
        orgId: ORG_A,
        occurredAt: new Date().toISOString(),
        month: "2026-12",
        monthlyTotal: "12000.00",
        thresholdAmount: "10000.00",
        triggerOrderId: "ORD-20261223-1",
        suggestedAction: "Call generate_sales_report",
      }),
      status: "pending",
      attempts: 0,
      last_error: null,
      created_at: new Date().toISOString(),
      published_at: null,
    });

    outbox.set(thresholdEvtId2, {
      event_id: thresholdEvtId2,
      org_id: ORG_A,
      event_type: "sales.threshold_reached",
      payload: JSON.stringify({
        eventId: thresholdEvtId2,
        eventType: "sales.threshold_reached",
        orgId: ORG_A,
        occurredAt: new Date().toISOString(),
        month: "2026-12",
        monthlyTotal: "13500.00",
        thresholdAmount: "10000.00",
        triggerOrderId: "ORD-20261223-2",
        suggestedAction: "Call generate_sales_report",
      }),
      status: "pending",
      attempts: 0,
      last_error: null,
      created_at: new Date().toISOString(),
      published_at: null,
    });

    const deliveredWebhooks: Array<{ url: string; headers: Headers; body: string }> = [];
    const resourceUpdated = vi.fn();
    let failWebhookOnce = true;

    const testEnv = {
      ...env,
      SHARED_DATABASE_URL: "postgres://user:pass@ep-test-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require",
    } as Cloudflare.Env & HyperdriveEnv;

    const fakeFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (failWebhookOnce) {
        failWebhookOnce = false;
        return new Response("upstream error", { status: 502 });
      }
      deliveredWebhooks.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    // Attempt 1: poll succeeds for order.created, webhook returns 502 -> message.retry()
    const msg1 = createFakeQueueMessage({
      tenant: { orgId: ORG_A, userId: USER_A, requestId: "req-1" },
      eventId: orderEvtId,
      eventType: "order.created",
    });
    await handleEventsBatch(
      { queue: "learn-mcp-step-15-events", messages: [msg1], ackAll() {}, retryAll() {} } as unknown as MessageBatch<EventQueueMessage>,
      testEnv,
      { fetcher: fakeFetcher, clientFactory, notifier: { resourceUpdated, resourcesChanged() {}, promptsChanged() {}, toolsChanged() {} } },
    );
    expect(msg1.retried).toBe(true);
    expect(msg1.acked).toBe(false);

    // Attempt 2 (retry): poll is deduplicated, webhook succeeds and is HMAC-signed!
    const msg1Retry = createFakeQueueMessage({
      tenant: { orgId: ORG_A, userId: USER_A, requestId: "req-1" },
      eventId: orderEvtId,
      eventType: "order.created",
    });
    await handleEventsBatch(
      { queue: "learn-mcp-step-15-events", messages: [msg1Retry], ackAll() {}, retryAll() {} } as unknown as MessageBatch<EventQueueMessage>,
      testEnv,
      { fetcher: fakeFetcher, clientFactory },
    );
    expect(msg1Retry.acked).toBe(true);
    expect(deliveredWebhooks).toHaveLength(1);
    const sig = deliveredWebhooks[0]!.headers.get("x-mcp-signature");
    const ts = deliveredWebhooks[0]!.headers.get("x-mcp-timestamp")!;
    const expectedSig = await signWebhookPayload(
      subWebhookA.webhookSecret!,
      ts,
      orderEvtId,
      deliveredWebhooks[0]!.body,
    );
    expect(sig).toBe(expectedSig);

    // Attempt 3 (post-success redelivery): persisted delivered_events prevents a second 200 webhook POST
    const msg1PostSuccess = createFakeQueueMessage({
      tenant: { orgId: ORG_A, userId: USER_A, requestId: "req-1" },
      eventId: orderEvtId,
      eventType: "order.created",
    });
    await handleEventsBatch(
      { queue: "learn-mcp-step-15-events", messages: [msg1PostSuccess], ackAll() {}, retryAll() {} } as unknown as MessageBatch<EventQueueMessage>,
      testEnv,
      { fetcher: fakeFetcher, clientFactory },
    );
    expect(msg1PostSuccess.acked).toBe(true);
    expect(msg1PostSuccess.retried).toBe(false);
    expect(deliveredWebhooks).toHaveLength(1);
    expect(
      await stubA.canDeliverEvent({
        eventId: orderEvtId,
        subscriptionId: subWebhookA.subscriptionId,
        eventType: "order.created",
      }),
    ).toEqual({ shouldDeliver: false, duplicate: true, thresholdAlreadySent: false });

    // Deliver threshold events 1 and 2: only the first should fire for 2026-12 at $10,000.00.
    const msgT1 = createFakeQueueMessage({
      tenant: { orgId: ORG_A, userId: USER_A, requestId: "req-2" },
      eventId: thresholdEvtId1,
      eventType: "sales.threshold_reached",
    });
    const msgT2 = createFakeQueueMessage({
      tenant: { orgId: ORG_A, userId: USER_A, requestId: "req-3" },
      eventId: thresholdEvtId2,
      eventType: "sales.threshold_reached",
    });
    await handleEventsBatch(
      { queue: "learn-mcp-step-15-events", messages: [msgT1, msgT2], ackAll() {}, retryAll() {} } as unknown as MessageBatch<EventQueueMessage>,
      testEnv,
      { fetcher: fakeFetcher, clientFactory, notifier: { resourceUpdated, resourcesChanged() {}, promptsChanged() {}, toolsChanged() {} } },
    );
    expect(msgT1.acked).toBe(true);
    expect(msgT2.acked).toBe(true);
    expect(resourceUpdated).toHaveBeenCalledTimes(1);
    expect(resourceUpdated).toHaveBeenCalledWith(EVENTS_RECENT_RESOURCE_URI);

    // USER_A polls: gets exactly 1 order.created + 1 sales.threshold_reached (no duplicates!)
    const polledA = await stubA.pollPendingEvents();
    expect(polledA.map((e) => e.eventId)).toEqual([orderEvtId, thresholdEvtId1]);
    expect(subPollA.subscriptionId).toBeTruthy();
    expect(subPushThresholdA.subscriptionId).toBeTruthy();

    // Removed user & Org B received nothing.
    expect(await stubRemoved.pollPendingEvents()).toEqual([]);
    expect(await stubB.pollPendingEvents()).toEqual([]);

    // DLQ marks permanent failure on outbox row.
    const dlqMsg = createFakeQueueMessage({
      tenant: { orgId: ORG_A, userId: USER_A, requestId: "req-dlq" },
      eventId: thresholdEvtId2,
      eventType: "sales.threshold_reached",
    });
    await handleEventsDlqBatch(
      { queue: "learn-mcp-step-15-events-dlq", messages: [dlqMsg], ackAll() {}, retryAll() {} } as unknown as MessageBatch<EventQueueMessage>,
      testEnv,
      { clientFactory },
    );
    expect(dlqMsg.acked).toBe(true);
    expect(outbox.get(thresholdEvtId2)?.status).toBe("failed");
  });

  it("advertises io.modelcontextprotocol/events and supports protocol methods and list_recent_events fallback", async () => {
    await seedEventOrgs();
    const fakeExecutor: SqlQueryExecutor = async (sql, params = []) => {
      if (sql.includes("FROM public.event_outbox")) {
        const orgId = String(params[0]);
        if (orgId !== ORG_A) return [];
        return [
          {
            event_id: "evt_demo_1",
            org_id: ORG_A,
            event_type: "order.created",
            payload: {
              eventId: "evt_demo_1",
              eventType: "order.created",
              orgId: ORG_A,
              occurredAt: "2026-12-23T12:00:00.000Z",
              orderId: "ORD-DEMO-1",
              orderDate: "2026-12-23",
              totalAmount: "250.00",
              lineCount: 1,
              totalUnits: 2,
              customerId: "CUST-1",
              customerName: "Axora Demo",
              suggestedAction: "Call show_orders_table",
            },
            status: "published",
            attempts: 1,
            last_error: null,
            created_at: "2026-12-23T12:00:00.000Z",
            published_at: "2026-12-23T12:00:01.000Z",
          },
        ];
      }
      return [];
    };

    const connA = await connectEventsClient(USER_A, ORG_A, fakeExecutor);
    const connB = await connectEventsClient(USER_B, ORG_B, fakeExecutor);
    try {
      const caps = connA.client.getServerCapabilities() as {
        extensions?: Record<string, unknown>;
      };
      expect(caps.extensions?.[EVENTS_EXTENSION_ID]).toBeDefined();

      const raw = connA.client as unknown as {
        request(
          request: { method: string; params: Record<string, unknown> },
          resultSchema: unknown,
        ): Promise<Record<string, unknown>>;
      };

      // Protocol method: events/subscribe
      const subscribed = (await raw.request(
        {
          method: EVENTS_SUBSCRIBE_METHOD,
          params: { eventType: "order.created", deliveryMode: "poll" },
        },
        z.unknown(),
      )) as { subscriptionId: string };
      expect(subscribed.subscriptionId).toMatch(/^sub_/);

      // Protocol method: events/subscriptions/list
      const listed = (await raw.request(
        {
          method: EVENTS_LIST_METHOD,
          params: {},
        },
        z.unknown(),
      )) as { subscriptions: Array<{ subscriptionId: string }> };
      expect(listed.subscriptions.some((s) => s.subscriptionId === subscribed.subscriptionId)).toBe(
        true,
      );

      // Protocol method: events/poll
      const polled = (await raw.request(
        {
          method: EVENTS_POLL_METHOD,
          params: { limit: 10 },
        },
        z.unknown(),
      )) as { events: unknown[] };
      expect(Array.isArray(polled.events)).toBe(true);

      // Protocol method: events/unsubscribe
      const unsubscribed = (await raw.request(
        {
          method: EVENTS_UNSUBSCRIBE_METHOD,
          params: { subscriptionId: subscribed.subscriptionId },
        },
        z.unknown(),
      )) as { removed: boolean };
      expect(unsubscribed.removed).toBe(true);

      // Fallback tool: list_recent_events (Org A sees its event; Org B sees 0)
      const fallbackA = await connA.client.callTool({
        name: "list_recent_events",
        arguments: { limit: 10 },
      });
      const parsedA = fallbackA.structuredContent as { orgId: string; count: number };
      expect(parsedA.orgId).toBe(ORG_A);
      expect(parsedA.count).toBe(1);

      const fallbackB = await connB.client.callTool({
        name: "list_recent_events",
        arguments: { limit: 10 },
      });
      const parsedB = fallbackB.structuredContent as { orgId: string; count: number };
      expect(parsedB.orgId).toBe(ORG_B);
      expect(parsedB.count).toBe(0);

      // Direct helper check for listRecentEvents
      const direct = await listRecentEvents(fakeExecutor, ORG_A, { limit: 5 });
      expect(direct.events[0]?.eventId).toBe("evt_demo_1");

      // resources/read on events://recent: Tenant A sees its event; Tenant B sees 0; unauthenticated gets Unauthorized
      const resA = await connA.client.readResource({ uri: EVENTS_RECENT_RESOURCE_URI });
      const parsedResA = JSON.parse((resA.contents[0] as { text: string }).text) as {
        orgId: string;
        count: number;
        events: Array<{ eventId: string }>;
      };
      expect(parsedResA.orgId).toBe(ORG_A);
      expect(parsedResA.count).toBe(1);
      expect(parsedResA.events[0]?.eventId).toBe("evt_demo_1");

      const resB = await connB.client.readResource({ uri: EVENTS_RECENT_RESOURCE_URI });
      const parsedResB = JSON.parse((resB.contents[0] as { text: string }).text) as {
        orgId: string;
        count: number;
        events: unknown[];
      };
      expect(parsedResB.orgId).toBe(ORG_B);
      expect(parsedResB.count).toBe(0);
      expect(parsedResB.events).toEqual([]);

      const unauthHandler = createMcpHandler(
        () => createServer(() => undefined, { queryExecutor: fakeExecutor }),
        { route: "/mcp", legacy: "reject" },
      );
      const unauthClient = new Client(
        { name: "unauth-events-res", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const unauthTransport = new StreamableHTTPClientTransport(new URL("http://localhost:8787/mcp"), {
        fetch: (input, init) => {
          const req = new Request(input, init);
          if (!req.headers.has("Host")) req.headers.set("Host", "localhost:8787");
          return unauthHandler.fetch(req);
        },
      });
      await unauthClient.connect(unauthTransport);
      try {
        const resUnauth = await unauthClient.readResource({ uri: EVENTS_RECENT_RESOURCE_URI });
        expect(JSON.parse((resUnauth.contents[0] as { text: string }).text)).toEqual({
          error: "Unauthorized",
        });
      } finally {
        await unauthClient.close();
        await unauthTransport.close();
      }
    } finally {
      await connA.close();
      await connB.close();
    }
  });
});
