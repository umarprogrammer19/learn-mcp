import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { McpServer, ServerContext, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type HyperdriveEnv, type TenantClientFactory } from "./db";
import { emitStructuredLog } from "./observability";
import type { SqlQueryExecutor } from "./sales-queries";
import {
  resolveVerifiedTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import {
  getUserStateStub,
  type EventDeliveryMode,
  type EventTypeName,
  type PendingEventItem,
  type SubscribeEventResult,
} from "./user-state";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_QUEUE_NAME = "learn-mcp-step-18-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-18-events-dlq";
export const EVENTS_RECENT_RESOURCE_URI = "events://recent";

export const EVENTS_SUBSCRIBE_METHOD = "events/subscribe";
export const EVENTS_UNSUBSCRIBE_METHOD = "events/unsubscribe";
export const EVENTS_POLL_METHOD = "events/poll";
export const EVENTS_LIST_METHOD = "events/subscriptions/list";

export const EventTypeSchema = z.enum(["order.created", "sales.threshold_reached"]);
export const DeliveryModeSchema = z.enum(["poll", "push", "webhook"]);

export class EventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventValidationError";
  }
}

export interface OrderCreatedPayload {
  eventId: string;
  eventType: "order.created";
  orgId: string;
  occurredAt: string;
  orderId: string;
  orderDate: string;
  totalAmount: string;
  lineCount: number;
  totalUnits: number;
  customerId: string;
  customerName: string;
  suggestedAction: string;
}

export interface SalesThresholdReachedPayload {
  eventId: string;
  eventType: "sales.threshold_reached";
  orgId: string;
  occurredAt: string;
  month: string;
  monthlyTotal: string;
  thresholdAmount: string;
  triggerOrderId: string;
  suggestedAction: string;
}

export type OutboxEventPayload = OrderCreatedPayload | SalesThresholdReachedPayload;

export interface OutboxEventRecord {
  eventId: string;
  orgId: string;
  eventType: EventTypeName;
  payload: OutboxEventPayload;
  status: "pending" | "published" | "failed";
  attempts: number;
  lastError?: string;
  createdAt: string;
  publishedAt?: string;
}

export interface EventQueueMessage {
  tenant: TenantEnvelope;
  eventId: string;
  eventType: EventTypeName;
}

const EventQueueMessageSchema = z.object({
  tenant: z.object({
    orgId: z.string().min(1).max(128),
    userId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(128),
  }),
  eventId: z.string().min(1).max(128),
  eventType: EventTypeSchema,
});

function isPrivateOrLocalIp(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return true;
  }

  // IPv4 dotted-quad check
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }

  // IPv6 unique local / link-local / mapped IPv4
  if (host.includes(":")) {
    if (
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:") ||
      host.startsWith("::ffff:")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates a webhook URL against SSRF rules: HTTPS only, no embedded
 * credentials, and no private, loopback, link-local, or internal hosts.
 */
export function validateWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new EventValidationError("Webhook URL must be a valid URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new EventValidationError("Webhook URL must use HTTPS.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new EventValidationError("Webhook URL must not contain embedded credentials.");
  }
  if (isPrivateOrLocalIp(parsed.hostname)) {
    throw new EventValidationError("Webhook URL must not target a private, loopback, or local address.");
  }
  return parsed;
}

export async function signWebhookPayload(
  secret: string,
  timestamp: string,
  eventId: string,
  body: string,
): Promise<string> {
  const rawKey = new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const data = new TextEncoder().encode(`${timestamp}.${eventId}.${body}`);
  const signature = await crypto.subtle.sign("HMAC", key, data);
  const hex = [...new Uint8Array(signature)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

export interface OrderForEvents {
  orderId: string;
  customerId: string;
  customerName: string;
  orderDate: string;
  lineCount: number;
  totalUnits: number;
  totalAmount: string;
}

/**
 * Inserts `order.created` and (if monthly sales >= company_settings.sales_threshold)
 * `sales.threshold_reached` into `public.event_outbox` inside the caller's
 * active Neon transaction. Rolled-back orders never leave outbox rows behind.
 */
export async function insertOrderEventsInTx(
  execute: SqlQueryExecutor,
  orgId: string,
  order: OrderForEvents,
): Promise<OutboxEventRecord[]> {
  const occurredAt = new Date().toISOString();
  const createdEvents: OutboxEventRecord[] = [];

  const orderEventId = `evt_${crypto.randomUUID()}`;
  const orderPayload: OrderCreatedPayload = {
    eventId: orderEventId,
    eventType: "order.created",
    orgId,
    occurredAt,
    orderId: order.orderId,
    orderDate: order.orderDate,
    totalAmount: order.totalAmount,
    lineCount: order.lineCount,
    totalUnits: order.totalUnits,
    customerId: order.customerId,
    customerName: order.customerName,
    suggestedAction:
      "Call show_orders_table or get_sales_summary to inspect the new order and updated revenue.",
  };

  await execute(
    `INSERT INTO public.event_outbox (event_id, org_id, event_type, payload, status)
     VALUES ($1, $2, 'order.created', $3::jsonb, 'pending')`,
    [orderEventId, orgId, JSON.stringify(orderPayload)],
  );

  createdEvents.push({
    eventId: orderEventId,
    orgId,
    eventType: "order.created",
    payload: orderPayload,
    status: "pending",
    attempts: 0,
    createdAt: occurredAt,
  });

  const month = order.orderDate.slice(0, 7);
  const monthlyRows = await execute(
    `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS monthly_total
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month],
  );
  const monthlyTotal = String(monthlyRows[0]?.monthly_total ?? "0.00");

  const settingsRows = await execute(
    `SELECT sales_threshold::numeric(12, 2)::text AS sales_threshold
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );
  const thresholdAmount = String(settingsRows[0]?.sales_threshold ?? "10000.00");

  if (Number(monthlyTotal) >= Number(thresholdAmount)) {
    const thresholdEventId = `evt_${crypto.randomUUID()}`;
    const thresholdPayload: SalesThresholdReachedPayload = {
      eventId: thresholdEventId,
      eventType: "sales.threshold_reached",
      orgId,
      occurredAt,
      month,
      monthlyTotal,
      thresholdAmount,
      triggerOrderId: order.orderId,
      suggestedAction:
        "Call generate_sales_report or show_sales_dashboard to review monthly performance against target.",
    };

    await execute(
      `INSERT INTO public.event_outbox (event_id, org_id, event_type, payload, status)
       VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb, 'pending')`,
      [thresholdEventId, orgId, JSON.stringify(thresholdPayload)],
    );

    createdEvents.push({
      eventId: thresholdEventId,
      orgId,
      eventType: "sales.threshold_reached",
      payload: thresholdPayload,
      status: "pending",
      attempts: 0,
      createdAt: occurredAt,
    });
  }

  return createdEvents;
}

/**
 * Publishes committed outbox events to Cloudflare Queues asynchronously so
 * `create_order` never blocks on slow clients or external webhooks.
 */
export async function enqueueOutboxEvents(
  env: { EVENTS_QUEUE?: Queue<EventQueueMessage> },
  tenant: Pick<TenantContext, "orgId" | "userId">,
  events: OutboxEventRecord[],
): Promise<{ queued: number }> {
  if (!env.EVENTS_QUEUE || events.length === 0) {
    return { queued: 0 };
  }
  let queued = 0;
  for (const event of events) {
    await env.EVENTS_QUEUE.send({
      tenant: {
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: crypto.randomUUID(),
      },
      eventId: event.eventId,
      eventType: event.eventType,
    });
    queued += 1;
  }
  return { queued };
}

export async function listRecentEvents(
  execute: SqlQueryExecutor,
  orgId: string,
  options?: { eventType?: EventTypeName; limit?: number },
): Promise<{ orgId: string; count: number; events: OutboxEventRecord[] }> {
  const limit = Math.max(1, Math.min(50, Math.trunc(options?.limit ?? 20)));
  const rows = options?.eventType
    ? await execute(
        `SELECT event_id, org_id, event_type, payload, status, attempts, last_error,
                created_at::text AS created_at, published_at::text AS published_at
         FROM public.event_outbox
         WHERE org_id = $1 AND event_type = $2
         ORDER BY created_at DESC
         LIMIT $3`,
        [orgId, options.eventType, limit],
      )
    : await execute(
        `SELECT event_id, org_id, event_type, payload, status, attempts, last_error,
                created_at::text AS created_at, published_at::text AS published_at
         FROM public.event_outbox
         WHERE org_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [orgId, limit],
      );

  const events: OutboxEventRecord[] = rows.map((row) => ({
    eventId: String(row.event_id),
    orgId: String(row.org_id),
    eventType: String(row.event_type) as EventTypeName,
    payload:
      typeof row.payload === "string"
        ? (JSON.parse(row.payload) as OutboxEventPayload)
        : (row.payload as OutboxEventPayload),
    status: String(row.status) as OutboxEventRecord["status"],
    attempts: Number(row.attempts ?? 0),
    ...(typeof row.last_error === "string" && row.last_error ? { lastError: row.last_error } : {}),
    createdAt: String(row.created_at),
    ...(typeof row.published_at === "string" && row.published_at
      ? { publishedAt: String(row.published_at) }
      : {}),
  }));

  return { orgId, count: events.length, events };
}

export interface EventsDeliveryDeps {
  fetcher?: typeof fetch;
  clientFactory?: TenantClientFactory;
  notifier?: ServerNotifier;
}

async function listCurrentOrgMemberIds(db: D1Database, orgId: string): Promise<string[]> {
  const result = await db
    .prepare("SELECT userId FROM member WHERE organizationId = ?")
    .bind(orgId)
    .all<{ userId: string }>();
  return (result.results ?? [])
    .map((row) => row.userId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

/**
 * Processes a batch from `learn-mcp-step-15-events`, delivering each outbox
 * event to currently-active members of `payload.orgId` whose `UserState` DO
 * subscribes to `eventType`. Throws on transient webhook errors so Queues
 * retries safely while `UserState` deduplicates already-delivered copies.
 */
export async function handleEventsBatch(
  batch: MessageBatch<EventQueueMessage>,
  env: Cloudflare.Env & HyperdriveEnv,
  deps?: EventsDeliveryDeps,
): Promise<void> {
  const fetcher = deps?.fetcher ?? fetch;

  for (const message of batch.messages) {
    const parsed = EventQueueMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      emitStructuredLog("error", "queue.events.invalid_message", {
        env,
        error: parsed.error,
        attrs: { issueCount: parsed.error.issues.length },
      });
      message.ack();
      continue;
    }

    const { tenant: envelope, eventId } = parsed.data;
    const tenant = await resolveVerifiedTenantContext(env, {
      extra: {
        sub: envelope.userId,
        orgId: envelope.orgId,
      },
    });
    if (!tenant) {
      emitStructuredLog("warn", "queue.events.invalid_tenant", {
        env,
        trace: { orgId: envelope.orgId },
        attrs: { eventId },
      });
      message.ack();
      continue;
    }

    try {
      const eventRow = await forTenant(
        env,
        tenant,
        async (execute) => {
          const rows = await execute(
            `SELECT event_id, org_id, event_type, payload, status
             FROM public.event_outbox
             WHERE org_id = $1 AND event_id = $2
             LIMIT 1`,
            [tenant.orgId, eventId],
          );
          return rows[0] ?? null;
        },
        deps?.clientFactory,
      );

      if (!eventRow) {
        message.ack();
        continue;
      }

      const payload =
        typeof eventRow.payload === "string"
          ? (JSON.parse(eventRow.payload) as OutboxEventPayload)
          : (eventRow.payload as OutboxEventPayload);

      // Defense-in-depth: never deliver an event whose payload orgId disagrees with the verified tenant.
      if (payload.orgId !== tenant.orgId) {
        throw new Error(`Tenant mismatch on outbox event ${eventId}.`);
      }

      const payloadJson = JSON.stringify(payload);
      const memberIds = await listCurrentOrgMemberIds(env.DB, tenant.orgId);

      for (const memberId of memberIds) {
        const stub = getUserStateStub(env, { orgId: tenant.orgId, userId: memberId });
        const subs = await stub.listEventSubscriptions(true);
        const matching = subs.filter((s) => s.eventType === payload.eventType);

        for (const sub of matching) {
          const thresholdMeta =
            payload.eventType === "sales.threshold_reached"
              ? { month: payload.month, thresholdAmount: payload.thresholdAmount }
              : {};

          if (sub.deliveryMode === "webhook") {
            const check = await stub.canDeliverEvent({
              eventId: payload.eventId,
              subscriptionId: sub.subscriptionId,
              eventType: payload.eventType,
              ...thresholdMeta,
            });
            if (!check.shouldDeliver) {
              continue;
            }
            if (!sub.webhookUrl || !sub.webhookSecret) {
              throw new Error(`Webhook subscription ${sub.subscriptionId} is missing URL or secret.`);
            }
            const validatedUrl = validateWebhookUrl(sub.webhookUrl);
            const timestamp = String(Math.floor(Date.now() / 1000));
            const signature = await signWebhookPayload(
              sub.webhookSecret,
              timestamp,
              payload.eventId,
              payloadJson,
            );
            const response = await fetcher(validatedUrl.toString(), {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-mcp-event-id": payload.eventId,
                "x-mcp-event-type": payload.eventType,
                "x-mcp-timestamp": timestamp,
                "x-mcp-signature": signature,
              },
              body: payloadJson,
              redirect: "manual",
              signal: AbortSignal.timeout(5_000),
            });
            if (response.status >= 300 && response.status < 400) {
              throw new Error(`Webhook redirect blocked (${response.status}).`);
            }
            if (!response.ok) {
              throw new Error(`Webhook delivery failed with HTTP ${response.status}.`);
            }
            await stub.recordEventDelivery({
              eventId: payload.eventId,
              subscriptionId: sub.subscriptionId,
              eventType: payload.eventType,
              deliveryMode: sub.deliveryMode,
              payloadJson,
              ...thresholdMeta,
            });
            continue;
          }

          const recorded = await stub.recordEventDelivery({
            eventId: payload.eventId,
            subscriptionId: sub.subscriptionId,
            eventType: payload.eventType,
            deliveryMode: sub.deliveryMode,
            payloadJson,
            ...thresholdMeta,
          });

          if (recorded.duplicate || !recorded.delivered) {
            continue;
          }

          if (sub.deliveryMode === "push") {
            deps?.notifier?.resourceUpdated(EVENTS_RECENT_RESOURCE_URI);
          }
        }
      }

      await forTenant(
        env,
        tenant,
        async (execute) => {
          await execute(
            `UPDATE public.event_outbox
             SET status = 'published',
                 attempts = attempts + 1,
                 last_error = NULL,
                 published_at = now()
             WHERE org_id = $1 AND event_id = $2`,
            [tenant.orgId, eventId],
          );
        },
        deps?.clientFactory,
      );

      message.ack();
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : "Unknown event delivery error";
      await forTenant(
        env,
        tenant,
        async (execute) => {
          await execute(
            `UPDATE public.event_outbox
             SET attempts = attempts + 1,
                 last_error = $3
             WHERE org_id = $1 AND event_id = $2`,
            [tenant.orgId, eventId, errMessage.slice(0, 500)],
          );
        },
        deps?.clientFactory,
      ).catch(() => {});
      message.retry();
    }
  }
}

/**
 * Dead-letter handler for `learn-mcp-step-15-events-dlq`: records permanent
 * delivery failure on the outbox row after Queue retries are exhausted.
 */
export async function handleEventsDlqBatch(
  batch: MessageBatch<EventQueueMessage>,
  env: Cloudflare.Env & HyperdriveEnv,
  deps?: Pick<EventsDeliveryDeps, "clientFactory">,
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = EventQueueMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      message.ack();
      continue;
    }
    const { tenant: envelope, eventId } = parsed.data;
    const tenant = await resolveVerifiedTenantContext(env, {
      extra: {
        sub: envelope.userId,
        orgId: envelope.orgId,
      },
    });
    if (tenant) {
      await forTenant(
        env,
        tenant,
        async (execute) => {
          await execute(
            `UPDATE public.event_outbox
             SET status = 'failed',
                 last_error = COALESCE(last_error, 'Moved to dead-letter queue after max retries.')
             WHERE org_id = $1 AND event_id = $2`,
            [tenant.orgId, eventId],
          );
        },
        deps?.clientFactory,
      ).catch(() => {});
    }
    message.ack();
  }
}

export const SubscribeParamsSchema = z
  .object({
    eventType: EventTypeSchema,
    deliveryMode: DeliveryModeSchema,
    webhookUrl: z.string().trim().url().max(2048).optional(),
  })
  .strict();

export const SubscribeResultSchema = z.object({
  subscriptionId: z.string(),
  eventType: EventTypeSchema,
  deliveryMode: DeliveryModeSchema,
  webhookUrl: z.string().optional(),
  webhookSecret: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const UnsubscribeParamsSchema = z
  .object({
    subscriptionId: z.string().min(1).max(128),
  })
  .strict();

export const UnsubscribeResultSchema = z.object({
  removed: z.boolean(),
  subscriptionId: z.string(),
});

export const PollParamsSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const PollResultSchema = z.object({
  events: z.array(
    z.object({
      eventId: z.string(),
      subscriptionId: z.string(),
      eventType: EventTypeSchema,
      payload: z.record(z.string(), z.unknown()),
      createdAt: z.number(),
    }),
  ),
});

export const ListSubscriptionsResultSchema = z.object({
  subscriptions: z.array(
    z.object({
      subscriptionId: z.string(),
      eventType: EventTypeSchema,
      deliveryMode: DeliveryModeSchema,
      webhookUrl: z.string().optional(),
      createdAt: z.number(),
      updatedAt: z.number(),
    }),
  ),
});

export async function subscribeUserToEvents(
  env: Pick<Cloudflare.Env, "USER_STATE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: z.infer<typeof SubscribeParamsSchema>,
): Promise<SubscribeEventResult> {
  if (input.deliveryMode === "webhook") {
    if (!input.webhookUrl) {
      throw new EventValidationError("webhookUrl is required when deliveryMode is 'webhook'.");
    }
    validateWebhookUrl(input.webhookUrl);
  }
  const stub = getUserStateStub(env, tenant);
  return stub.subscribeEvents({
    eventType: input.eventType,
    deliveryMode: input.deliveryMode,
    webhookUrl: input.webhookUrl,
  });
}

export async function unsubscribeUserFromEvents(
  env: Pick<Cloudflare.Env, "USER_STATE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  subscriptionId: string,
): Promise<{ removed: boolean; subscriptionId: string }> {
  const stub = getUserStateStub(env, tenant);
  return stub.unsubscribeEvents(subscriptionId);
}

export async function listUserEventSubscriptions(
  env: Pick<Cloudflare.Env, "USER_STATE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
) {
  const stub = getUserStateStub(env, tenant);
  return stub.listEventSubscriptions(false);
}

export interface PolledEventItem {
  eventId: string;
  subscriptionId: string;
  eventType: EventTypeName;
  payload: Record<string, unknown>;
  createdAt: number;
}

export async function pollUserPendingEvents(
  env: Pick<Cloudflare.Env, "USER_STATE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  limit?: number,
): Promise<PolledEventItem[]> {
  const stub = getUserStateStub(env, tenant);
  const items = await stub.pollPendingEvents(limit);
  return items.map((item) => ({
    eventId: item.eventId,
    subscriptionId: item.subscriptionId,
    eventType: item.eventType,
    payload: JSON.parse(item.payloadJson) as Record<string, unknown>,
    createdAt: item.createdAt,
  }));
}

export interface CreateEventsExtensionDeps {
  env: Cloudflare.Env;
  requireTenantContext: (ctx: ServerContext) => Promise<TenantContext | null>;
}

export interface EventsExtension {
  attach(mcp: McpServer): void;
}

export function createEventsExtension(deps: CreateEventsExtensionDeps): EventsExtension {
  return {
    attach(mcp: McpServer) {
      const server = mcp.server;
      server.assertCanSetRequestHandler(EVENTS_SUBSCRIBE_METHOD);
      server.assertCanSetRequestHandler(EVENTS_UNSUBSCRIBE_METHOD);
      server.assertCanSetRequestHandler(EVENTS_POLL_METHOD);
      server.assertCanSetRequestHandler(EVENTS_LIST_METHOD);

      const requireTenant = async (ctx: ServerContext): Promise<TenantContext> => {
        const tenant = await deps.requireTenantContext(ctx);
        if (!tenant) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Unauthorized: valid organization membership is required.",
          );
        }
        return tenant;
      };

      server.setRequestHandler(
        EVENTS_SUBSCRIBE_METHOD,
        { params: SubscribeParamsSchema, result: SubscribeResultSchema },
        async (params, ctx) => {
          const tenant = await requireTenant(ctx);
          try {
            return await subscribeUserToEvents(deps.env, tenant, params);
          } catch (error) {
            if (error instanceof EventValidationError) {
              throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
            }
            throw error;
          }
        },
      );

      server.setRequestHandler(
        EVENTS_UNSUBSCRIBE_METHOD,
        { params: UnsubscribeParamsSchema, result: UnsubscribeResultSchema },
        async (params, ctx) => {
          const tenant = await requireTenant(ctx);
          return unsubscribeUserFromEvents(deps.env, tenant, params.subscriptionId);
        },
      );

      server.setRequestHandler(
        EVENTS_POLL_METHOD,
        { params: PollParamsSchema, result: PollResultSchema },
        async (params, ctx) => {
          const tenant = await requireTenant(ctx);
          const events = await pollUserPendingEvents(deps.env, tenant, params.limit);
          return { events };
        },
      );

      server.setRequestHandler(
        EVENTS_LIST_METHOD,
        { params: z.object({}), result: ListSubscriptionsResultSchema },
        async (_params, ctx) => {
          const tenant = await requireTenant(ctx);
          const subscriptions = await listUserEventSubscriptions(deps.env, tenant);
          return { subscriptions };
        },
      );

      server.registerCapabilities({
        extensions: {
          [EVENTS_EXTENSION_ID]: {
            deliveryModes: ["poll", "push", "webhook"] satisfies EventDeliveryMode[],
            eventTypes: ["order.created", "sales.threshold_reached"] satisfies EventTypeName[],
          },
        },
      });
    },
  };
}
