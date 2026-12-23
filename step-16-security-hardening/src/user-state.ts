import { DurableObject } from "cloudflare:workers";
import { tenantUserObjectName, type TenantContext } from "./tenant";

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const WRITE_LIMIT_MAX = 20;
export const WRITE_LIMIT_WINDOW_MS = RATE_LIMIT_WINDOW_MS;
export const REPORT_USER_LIMIT_MAX = 5;
export const REPORT_TENANT_LIMIT_MAX = 15;
export const IMPORT_USER_LIMIT_MAX = 5;
export const IMPORT_TENANT_LIMIT_MAX = 10;
export const SEARCH_USER_LIMIT_MAX = 30;
export const SEARCH_TENANT_LIMIT_MAX = 90;
export const EVENTS_READ_USER_LIMIT_MAX = 30;
export const EVENTS_READ_TENANT_LIMIT_MAX = 90;

export type RateLimitBucket = "write" | "report" | "import" | "search" | "events_read";

export const RATE_LIMIT_POLICIES: Record<
  RateLimitBucket,
  { userMax: number; tenantMax: number | null; windowMs: number; label: string }
> = {
  write: {
    userMax: WRITE_LIMIT_MAX,
    tenantMax: null,
    windowMs: RATE_LIMIT_WINDOW_MS,
    label: "write-tool",
  },
  report: {
    userMax: REPORT_USER_LIMIT_MAX,
    tenantMax: REPORT_TENANT_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
    label: "sales-report",
  },
  import: {
    userMax: IMPORT_USER_LIMIT_MAX,
    tenantMax: IMPORT_TENANT_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
    label: "bulk-import",
  },
  search: {
    userMax: SEARCH_USER_LIMIT_MAX,
    tenantMax: SEARCH_TENANT_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
    label: "semantic-search",
  },
  events_read: {
    userMax: EVENTS_READ_USER_LIMIT_MAX,
    tenantMax: EVENTS_READ_TENANT_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_MS,
    label: "events-read",
  },
};

export const DRAFT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 50;
export const MAX_DRAFT_QUANTITY = 1000;

export const CLEANUP_SERVICE_IDENTITY = {
  actor: "system:user-state-cleanup",
  scope: "draft:cleanup",
} as const;

export interface DraftOrderItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  draftId: string;
  customerId: string;
  orderDate?: string;
  items: DraftOrderItem[];
  updatedAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtIso: string;
}

export interface UpsertDraftItemInput {
  customerId: string;
  orderDate?: string;
  productId: string;
  quantity: number;
  nowMs?: number;
}

export type EventTypeName = "order.created" | "sales.threshold_reached";
export type EventDeliveryMode = "poll" | "push" | "webhook";

export interface EventSubscription {
  subscriptionId: string;
  eventType: EventTypeName;
  deliveryMode: EventDeliveryMode;
  webhookUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredEventSubscription extends EventSubscription {
  webhookSecret?: string;
}

export interface SubscribeEventInput {
  eventType: EventTypeName;
  deliveryMode: EventDeliveryMode;
  webhookUrl?: string;
  nowMs?: number;
}

export interface SubscribeEventResult extends EventSubscription {
  webhookSecret?: string;
}

export interface PendingEventItem {
  eventId: string;
  subscriptionId: string;
  eventType: EventTypeName;
  payloadJson: string;
  createdAt: number;
}

export interface RecordEventDeliveryInput {
  eventId: string;
  subscriptionId: string;
  eventType: EventTypeName;
  deliveryMode: EventDeliveryMode;
  payloadJson: string;
  month?: string;
  thresholdAmount?: string;
  nowMs?: number;
}

export interface RecordEventDeliveryResult {
  delivered: boolean;
  duplicate: boolean;
  thresholdAlreadySent: boolean;
}

export class UserStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserStateError";
  }
}

export function getUserStateStub(
  env: Pick<Cloudflare.Env, "USER_STATE">,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const name = tenantUserObjectName(ctx);
  // `cf workers types` types `bindings.durableObject` as `DurableObjectNamespace<undefined>`,
  // while `UserState` is exported from this same Worker with RPC methods.
  return env.USER_STATE.get(
    env.USER_STATE.idFromName(name),
  ) as unknown as DurableObjectStub<UserState>;
}

/**
 * Returns the tenant-wide UserState Durable Object stub used for
 * organization-level rolling-window rate limits.
 */
export function getTenantRateLimitStub(
  env: Pick<Cloudflare.Env, "USER_STATE">,
  ctx: Pick<TenantContext, "orgId">,
): DurableObjectStub<UserState> {
  const name = `org:${ctx.orgId}:tenant-limits`;
  return env.USER_STATE.get(
    env.USER_STATE.idFromName(name),
  ) as unknown as DurableObjectStub<UserState>;
}

export class UserState extends DurableObject<Cloudflare.Env> {
  private schemaReady = false;

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        draft_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        order_date TEXT,
        items_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_limit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rate_limit_events_bucket_ts_idx
        ON rate_limit_events (bucket, ts);
      CREATE TABLE IF NOT EXISTS event_subscriptions (
        subscription_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        webhook_url TEXT,
        webhook_secret TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS delivered_events (
        event_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        delivered_at INTEGER NOT NULL,
        PRIMARY KEY (event_id, subscription_id)
      );
      CREATE TABLE IF NOT EXISTS pending_poll_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (event_id, subscription_id)
      );
      CREATE TABLE IF NOT EXISTS threshold_alerts (
        month TEXT PRIMARY KEY,
        threshold_amount TEXT NOT NULL,
        event_id TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS consumed_confirmations (
        jti TEXT PRIMARY KEY,
        consumed_at INTEGER NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  /**
   * Atomically enforces and records a rolling-window rate limit for `bucket`.
   */
  async checkAndRecordRateLimit(
    bucket: RateLimitBucket,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<RateLimitResult> {
    this.ensureSchema();
    const cutoff = nowMs - windowMs;

    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM rate_limit_events WHERE bucket = ? AND ts <= ?",
        bucket,
        cutoff,
      );

      const rows = this.ctx.storage.sql
        .exec<{ ts: number }>(
          "SELECT ts FROM rate_limit_events WHERE bucket = ? ORDER BY ts ASC",
          bucket,
        )
        .toArray();

      if (rows.length >= limit) {
        const oldestTs = Number(rows[0]!.ts);
        const resetAtMs = oldestTs + windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
        return {
          allowed: false,
          count: rows.length,
          limit,
          remaining: 0,
          retryAfterSeconds,
          resetAtIso: new Date(resetAtMs).toISOString(),
        };
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO rate_limit_events (bucket, ts) VALUES (?, ?)",
        bucket,
        nowMs,
      );
      const nextCount = rows.length + 1;
      return {
        allowed: true,
        count: nextCount,
        limit,
        remaining: limit - nextCount,
        retryAfterSeconds: 0,
        resetAtIso: new Date(nowMs + windowMs).toISOString(),
      };
    });
  }

  async checkAndRecordWrite(nowMs = Date.now()): Promise<RateLimitResult> {
    return this.checkAndRecordRateLimit("write", WRITE_LIMIT_MAX, WRITE_LIMIT_WINDOW_MS, nowMs);
  }

  private getDraftSync(): DraftOrder | null {
    this.ensureSchema();
    const row = this.ctx.storage.sql
      .exec<{
        draft_id: string;
        customer_id: string;
        order_date: string | null;
        items_json: string;
        updated_at: number;
      }>("SELECT draft_id, customer_id, order_date, items_json, updated_at FROM draft_state WHERE id = 1")
      .toArray()[0];

    if (!row) return null;
    const items = JSON.parse(row.items_json) as DraftOrderItem[];
    return {
      draftId: row.draft_id,
      customerId: row.customer_id,
      ...(row.order_date ? { orderDate: row.order_date } : {}),
      items,
      updatedAt: Number(row.updated_at),
    };
  }

  async getDraft(): Promise<DraftOrder | null> {
    return this.getDraftSync();
  }

  async upsertDraftItem(input: UpsertDraftItemInput): Promise<DraftOrder> {
    this.ensureSchema();
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > MAX_DRAFT_QUANTITY) {
      throw new UserStateError(`Quantity must be an integer between 1 and ${MAX_DRAFT_QUANTITY}.`);
    }

    const now = input.nowMs ?? Date.now();
    const existing = this.getDraftSync();

    if (existing && existing.customerId !== input.customerId) {
      throw new UserStateError(
        `Active draft already belongs to customer '${existing.customerId}'. Call clear_draft first before starting a draft for '${input.customerId}'.`,
      );
    }

    const draftId = existing?.draftId ?? crypto.randomUUID();
    const items: DraftOrderItem[] = existing ? existing.items.map((item) => ({ ...item })) : [];
    const existingIdx = items.findIndex((item) => item.productId === input.productId);

    if (existingIdx >= 0) {
      items[existingIdx] = { productId: input.productId, quantity: input.quantity };
    } else {
      if (items.length >= MAX_DRAFT_ITEMS) {
        throw new UserStateError(`Draft cannot exceed ${MAX_DRAFT_ITEMS} distinct items.`);
      }
      items.push({ productId: input.productId, quantity: input.quantity });
    }

    const orderDate = input.orderDate ?? existing?.orderDate ?? null;
    this.ctx.storage.sql.exec(
      `INSERT INTO draft_state (id, draft_id, customer_id, order_date, items_json, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE
         SET draft_id = excluded.draft_id,
             customer_id = excluded.customer_id,
             order_date = excluded.order_date,
             items_json = excluded.items_json,
             updated_at = excluded.updated_at`,
      draftId,
      input.customerId,
      orderDate,
      JSON.stringify(items),
      now,
    );

    await this.ctx.storage.setAlarm(now + DRAFT_IDLE_TTL_MS);

    return {
      draftId,
      customerId: input.customerId,
      ...(orderDate ? { orderDate } : {}),
      items,
      updatedAt: now,
    };
  }

  async clearDraft(): Promise<{ cleared: boolean; draftId: string | null }> {
    const existing = this.getDraftSync();
    this.ctx.storage.sql.exec("DELETE FROM draft_state WHERE id = 1");
    await this.ctx.storage.deleteAlarm();
    return {
      cleared: existing !== null,
      draftId: existing?.draftId ?? null,
    };
  }

  async runCleanupIfIdle(
    nowMs = Date.now(),
  ): Promise<{ cleaned: boolean; rescheduledTo?: number; serviceIdentity: typeof CLEANUP_SERVICE_IDENTITY }> {
    const existing = this.getDraftSync();
    if (!existing) {
      return { cleaned: false, serviceIdentity: CLEANUP_SERVICE_IDENTITY };
    }
    if (nowMs - existing.updatedAt >= DRAFT_IDLE_TTL_MS) {
      this.ctx.storage.sql.exec("DELETE FROM draft_state WHERE id = 1");
      return { cleaned: true, serviceIdentity: CLEANUP_SERVICE_IDENTITY };
    }
    const nextAlarm = existing.updatedAt + DRAFT_IDLE_TTL_MS;
    await this.ctx.storage.setAlarm(nextAlarm);
    return { cleaned: false, rescheduledTo: nextAlarm, serviceIdentity: CLEANUP_SERVICE_IDENTITY };
  }

  async alarm(): Promise<void> {
    await this.runCleanupIfIdle(Date.now());
  }

  async subscribeEvents(input: SubscribeEventInput): Promise<SubscribeEventResult> {
    this.ensureSchema();
    const now = input.nowMs ?? Date.now();
    const existing = this.ctx.storage.sql
      .exec<{
        subscription_id: string;
        webhook_secret: string | null;
        created_at: number;
      }>(
        `SELECT subscription_id, webhook_secret, created_at
         FROM event_subscriptions
         WHERE event_type = ? AND delivery_mode = ?
         LIMIT 1`,
        input.eventType,
        input.deliveryMode,
      )
      .toArray()[0];

    const subscriptionId = existing?.subscription_id ?? `sub_${crypto.randomUUID()}`;
    const createdAt = existing ? Number(existing.created_at) : now;
    const webhookSecret =
      input.deliveryMode === "webhook"
        ? existing?.webhook_secret ?? crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "")
        : null;
    const webhookUrl = input.deliveryMode === "webhook" ? input.webhookUrl ?? null : null;

    this.ctx.storage.sql.exec(
      `INSERT INTO event_subscriptions (
         subscription_id, event_type, delivery_mode, webhook_url, webhook_secret, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (subscription_id) DO UPDATE SET
         webhook_url = excluded.webhook_url,
         webhook_secret = excluded.webhook_secret,
         updated_at = excluded.updated_at`,
      subscriptionId,
      input.eventType,
      input.deliveryMode,
      webhookUrl,
      webhookSecret,
      createdAt,
      now,
    );

    return {
      subscriptionId,
      eventType: input.eventType,
      deliveryMode: input.deliveryMode,
      ...(webhookUrl ? { webhookUrl } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
      createdAt,
      updatedAt: now,
    };
  }

  async unsubscribeEvents(subscriptionId: string): Promise<{ removed: boolean; subscriptionId: string }> {
    this.ensureSchema();
    const existing = this.ctx.storage.sql
      .exec<{ subscription_id: string }>(
        "SELECT subscription_id FROM event_subscriptions WHERE subscription_id = ?",
        subscriptionId,
      )
      .toArray();
    if (existing.length === 0) {
      return { removed: false, subscriptionId };
    }
    this.ctx.storage.sql.exec(
      "DELETE FROM event_subscriptions WHERE subscription_id = ?",
      subscriptionId,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM pending_poll_events WHERE subscription_id = ?",
      subscriptionId,
    );
    return { removed: true, subscriptionId };
  }

  async listEventSubscriptions(includeSecrets = false): Promise<StoredEventSubscription[]> {
    this.ensureSchema();
    const rows = this.ctx.storage.sql
      .exec<{
        subscription_id: string;
        event_type: string;
        delivery_mode: string;
        webhook_url: string | null;
        webhook_secret: string | null;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT subscription_id, event_type, delivery_mode, webhook_url, webhook_secret, created_at, updated_at
         FROM event_subscriptions
         ORDER BY created_at ASC`,
      )
      .toArray();

    return rows.map((row) => ({
      subscriptionId: row.subscription_id,
      eventType: row.event_type as EventTypeName,
      deliveryMode: row.delivery_mode as EventDeliveryMode,
      ...(row.webhook_url ? { webhookUrl: row.webhook_url } : {}),
      ...(includeSecrets && row.webhook_secret ? { webhookSecret: row.webhook_secret } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  async canDeliverEvent(input: {
    eventId: string;
    subscriptionId: string;
    eventType: EventTypeName;
    month?: string;
    thresholdAmount?: string;
  }): Promise<{ shouldDeliver: boolean; duplicate: boolean; thresholdAlreadySent: boolean }> {
    this.ensureSchema();
    const alreadyDelivered = this.ctx.storage.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM delivered_events WHERE event_id = ? AND subscription_id = ? LIMIT 1",
        input.eventId,
        input.subscriptionId,
      )
      .toArray();
    if (alreadyDelivered.length > 0) {
      return { shouldDeliver: false, duplicate: true, thresholdAlreadySent: false };
    }

    if (input.eventType === "sales.threshold_reached" && input.month && input.thresholdAmount) {
      const priorThreshold = this.ctx.storage.sql
        .exec<{ threshold_amount: string; event_id: string }>(
          "SELECT threshold_amount, event_id FROM threshold_alerts WHERE month = ? LIMIT 1",
          input.month,
        )
        .toArray()[0];

      if (
        priorThreshold &&
        priorThreshold.event_id !== input.eventId &&
        Number(priorThreshold.threshold_amount) >= Number(input.thresholdAmount)
      ) {
        return { shouldDeliver: false, duplicate: true, thresholdAlreadySent: true };
      }
    }

    return { shouldDeliver: true, duplicate: false, thresholdAlreadySent: false };
  }

  async recordEventDelivery(input: RecordEventDeliveryInput): Promise<RecordEventDeliveryResult> {
    this.ensureSchema();
    const now = input.nowMs ?? Date.now();

    const alreadyDelivered = this.ctx.storage.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM delivered_events WHERE event_id = ? AND subscription_id = ? LIMIT 1",
        input.eventId,
        input.subscriptionId,
      )
      .toArray();
    if (alreadyDelivered.length > 0) {
      return { delivered: false, duplicate: true, thresholdAlreadySent: false };
    }

    if (input.eventType === "sales.threshold_reached" && input.month && input.thresholdAmount) {
      const priorThreshold = this.ctx.storage.sql
        .exec<{ threshold_amount: string; event_id: string }>(
          "SELECT threshold_amount, event_id FROM threshold_alerts WHERE month = ? LIMIT 1",
          input.month,
        )
        .toArray()[0];

      if (
        priorThreshold &&
        priorThreshold.event_id !== input.eventId &&
        Number(priorThreshold.threshold_amount) >= Number(input.thresholdAmount)
      ) {
        return { delivered: false, duplicate: true, thresholdAlreadySent: true };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO threshold_alerts (month, threshold_amount, event_id, sent_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (month) DO UPDATE SET
           threshold_amount = excluded.threshold_amount,
           event_id = excluded.event_id,
           sent_at = excluded.sent_at`,
        input.month,
        input.thresholdAmount,
        input.eventId,
        now,
      );
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO delivered_events (event_id, subscription_id, delivered_at) VALUES (?, ?, ?)",
      input.eventId,
      input.subscriptionId,
      now,
    );

    if (input.deliveryMode === "poll" || input.deliveryMode === "push") {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO pending_poll_events (
           event_id, subscription_id, event_type, payload_json, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
        input.eventId,
        input.subscriptionId,
        input.eventType,
        input.payloadJson,
        now,
      );
    }

    return { delivered: true, duplicate: false, thresholdAlreadySent: false };
  }

  async pollPendingEvents(limit = 50): Promise<PendingEventItem[]> {
    this.ensureSchema();
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.ctx.storage.sql
      .exec<{
        id: number;
        event_id: string;
        subscription_id: string;
        event_type: string;
        payload_json: string;
        created_at: number;
      }>(
        `SELECT id, event_id, subscription_id, event_type, payload_json, created_at
         FROM pending_poll_events
         ORDER BY id ASC
         LIMIT ?`,
        boundedLimit,
      )
      .toArray();

    if (rows.length > 0) {
      const maxId = Number(rows[rows.length - 1]!.id);
      this.ctx.storage.sql.exec("DELETE FROM pending_poll_events WHERE id <= ?", maxId);
    }

    return rows.map((row) => ({
      eventId: row.event_id,
      subscriptionId: row.subscription_id,
      eventType: row.event_type as EventTypeName,
      payloadJson: row.payload_json,
      createdAt: Number(row.created_at),
    }));
  }

  async clearAllEventSubscriptions(): Promise<void> {
    this.ensureSchema();
    this.ctx.storage.sql.exec("DELETE FROM event_subscriptions");
    this.ctx.storage.sql.exec("DELETE FROM pending_poll_events");
  }

  /**
   * Atomically marks a confirmation nonce (`jti`) as consumed. Returns `true`
   * on first use and `false` on any replay attempt.
   */
  async consumeConfirmationNonce(jti: string, nowMs = Date.now()): Promise<boolean> {
    this.ensureSchema();
    const cutoff = nowMs - 60 * 60 * 1000;
    this.ctx.storage.sql.exec("DELETE FROM consumed_confirmations WHERE consumed_at < ?", cutoff);
    const existing = this.ctx.storage.sql
      .exec<{ jti: string }>("SELECT jti FROM consumed_confirmations WHERE jti = ? LIMIT 1", jti)
      .toArray();
    if (existing.length > 0) {
      return false;
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO consumed_confirmations (jti, consumed_at) VALUES (?, ?)",
      jti,
      nowMs,
    );
    return true;
  }

  async fetch(_request: Request): Promise<Response> {
    return Response.json({ status: "UserState ready" });
  }
}
