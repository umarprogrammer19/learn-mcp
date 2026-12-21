import { DurableObject } from "cloudflare:workers";
import { tenantUserObjectName, type TenantContext } from "./tenant";

export const WRITE_LIMIT_MAX = 20;
export const WRITE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 50;
export const MAX_DRAFT_QUANTITY = 1000;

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
      CREATE TABLE IF NOT EXISTS write_rate_limit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS write_rate_limit_ts_idx
        ON write_rate_limit (ts);
    `);
    this.schemaReady = true;
  }

  async checkAndRecordWrite(nowMs = Date.now()): Promise<RateLimitResult> {
    this.ensureSchema();
    const cutoff = nowMs - WRITE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM write_rate_limit WHERE ts <= ?", cutoff);

    const rows = this.ctx.storage.sql
      .exec<{ ts: number }>("SELECT ts FROM write_rate_limit ORDER BY ts ASC")
      .toArray();

    if (rows.length >= WRITE_LIMIT_MAX) {
      const oldestTs = Number(rows[0]!.ts);
      const resetAtMs = oldestTs + WRITE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
      return {
        allowed: false,
        count: rows.length,
        limit: WRITE_LIMIT_MAX,
        remaining: 0,
        retryAfterSeconds,
        resetAtIso: new Date(resetAtMs).toISOString(),
      };
    }

    this.ctx.storage.sql.exec("INSERT INTO write_rate_limit (ts) VALUES (?)", nowMs);
    const nextCount = rows.length + 1;
    return {
      allowed: true,
      count: nextCount,
      limit: WRITE_LIMIT_MAX,
      remaining: WRITE_LIMIT_MAX - nextCount,
      retryAfterSeconds: 0,
      resetAtIso: new Date(nowMs + WRITE_LIMIT_WINDOW_MS).toISOString(),
    };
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

  async runCleanupIfIdle(nowMs = Date.now()): Promise<{ cleaned: boolean; rescheduledTo?: number }> {
    const existing = this.getDraftSync();
    if (!existing) {
      return { cleaned: false };
    }
    if (nowMs - existing.updatedAt >= DRAFT_IDLE_TTL_MS) {
      this.ctx.storage.sql.exec("DELETE FROM draft_state WHERE id = 1");
      return { cleaned: true };
    }
    const nextAlarm = existing.updatedAt + DRAFT_IDLE_TTL_MS;
    await this.ctx.storage.setAlarm(nextAlarm);
    return { cleaned: false, rescheduledTo: nextAlarm };
  }

  async alarm(): Promise<void> {
    await this.runCleanupIfIdle(Date.now());
  }

  async fetch(_request: Request): Promise<Response> {
    return Response.json({ status: "UserState ready" });
  }
}
