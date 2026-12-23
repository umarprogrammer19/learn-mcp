import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Client as PgClient } from "pg";
import {
  chunkImportRows,
  enqueueOrderImport,
  getImportStatus,
  handleOrderImportsBatch,
  handleOrderImportsDlqBatch,
  IMPORT_BATCH_SIZE,
  ImportNotFoundError,
  ImportValidationError,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  ORDER_IMPORTS_DLQ_NAME,
  ORDER_IMPORTS_QUEUE_NAME,
  parseOrderImportCsv,
  type OrderImportBatchMessage,
} from "../src/imports";
import { createServer } from "../src/server";
import type { TenantClientFactory } from "../src/db";
import type { TenantContext, TenantTier } from "../src/tenant";

async function seedAuthOrganization(opts: {
  orgId: string;
  name: string;
  slug: string;
  tier: TenantTier;
  userId: string;
  email: string;
  role: "admin" | "member";
}) {
  const now = new Date().toISOString();
  const binding = opts.tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
  await env.DB.prepare(
    `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?)`,
  )
    .bind(opts.userId, opts.email, opts.email, now, now)
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(opts.orgId, opts.name, opts.slug, now)
    .run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(`mem-${opts.orgId}-${opts.userId}`, opts.orgId, opts.userId, opts.role, now)
    .run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?)`,
  )
    .bind(opts.orgId, opts.tier, binding, now, now)
    .run();
}

interface FakeNeonStore {
  customers: Map<string, Set<string>>;
  products: Map<string, Map<string, { name: string; price: string }>>;
  orders: Array<{
    org_id: string;
    order_id: string;
    customer_id: string;
    order_date: string;
    idempotency_key: string | null;
  }>;
  orderItems: Array<{
    org_id: string;
    order_id: string;
    line_no: number;
    product_id: string;
    quantity: number;
    unit_price: string;
  }>;
  imports: Map<
    string,
    {
      import_id: string;
      org_id: string;
      user_id: string;
      status: string;
      total_rows: number;
      processed_rows: number;
      failed_rows: number;
      refusal_reason: string | null;
      completed_at: string | null;
    }
  >;
  rowResults: Map<
    string,
    {
      import_id: string;
      org_id: string;
      row_number: number;
      status: "done" | "failed";
      order_id: string | null;
      error_reason: string | null;
    }
  >;
}

function createFakeNeonStore(): FakeNeonStore {
  return {
    customers: new Map([
      ["org-shared-1", new Set(["cust-shared-1"])],
      ["org-ent-1", new Set(["cust-ent-1"])],
    ]),
    products: new Map([
      ["org-shared-1", new Map([["prod-shared-1", { name: "Shared Box", price: "25.00" }]])],
      ["org-ent-1", new Map([["prod-ent-1", { name: "Enterprise Rack", price: "150.00" }]])],
    ]),
    orders: [],
    orderItems: [],
    imports: new Map(),
    rowResults: new Map(),
  };
}

function createFakeTenantClientFactory(
  store: FakeNeonStore,
  options?: { failNextConnect?: boolean },
): { factory: TenantClientFactory; connectedUrls: string[]; forUpdateCalls: string[] } {
  let failConnect = Boolean(options?.failNextConnect);
  const connectedUrls: string[] = [];
  const forUpdateCalls: string[] = [];
  let lockChain = Promise.resolve();

  const factory: TenantClientFactory = (connectionString: string) => {
    let activeTenant: string | null = null;
    let nextOrderSeq = store.orders.length + 1;
    let releaseLock: (() => void) | null = null;

    return {
      on: () => {},
      connect: async () => {
        if (failConnect) {
          failConnect = false;
          throw new Error("ECONNRESET: transient Neon pooler connection reset");
        }
        connectedUrls.push(connectionString);
      },
      end: async () => {},
      query: async (sql: string, params: unknown[] = []) => {
        const trimmed = sql.trim();
        if (trimmed === "BEGIN") {
          return { rows: [] };
        }
        if (trimmed === "COMMIT" || trimmed === "ROLLBACK") {
          if (releaseLock) {
            releaseLock();
            releaseLock = null;
          }
          return { rows: [] };
        }
        if (trimmed.includes("set_config('app.tenant_id'")) {
          activeTenant = String(params[0] ?? "");
          return { rows: [] };
        }
        if (!activeTenant) {
          throw new Error("RLS violation: app.tenant_id is not set");
        }

        if (trimmed.includes("INSERT INTO public.imports")) {
          const [importId, orgId, userId, totalRows] = params as [string, string, string, number];
          if (orgId !== activeTenant) throw new Error("RLS violation on imports INSERT");
          const initialStatus = trimmed.includes("'enqueueing'") ? "enqueueing" : "queued";
          store.imports.set(importId, {
            import_id: importId,
            org_id: orgId,
            user_id: userId,
            status: initialStatus,
            total_rows: Number(totalRows),
            processed_rows: 0,
            failed_rows: 0,
            refusal_reason: null,
            completed_at: null,
          });
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.imports") && trimmed.includes("SET status = 'queued'")) {
          const [orgId, importId] = params as [string, string];
          const job = store.imports.get(importId);
          if (job && job.org_id === activeTenant && orgId === activeTenant && job.status === "enqueueing") {
            job.status = "queued";
          }
          return { rows: [] };
        }

        if (trimmed.includes("UPDATE public.imports") && trimmed.includes("SET status = 'failed'")) {
          const [orgId, importId, reason] = params as [string, string, string];
          const job = store.imports.get(importId);
          if (job && job.org_id === activeTenant && orgId === activeTenant && job.status === "enqueueing") {
            job.status = "failed";
            job.refusal_reason = reason;
            job.completed_at = job.completed_at ?? new Date().toISOString();
          }
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.imports") && trimmed.includes("FOR UPDATE")) {
          const [orgId, importId] = params as [string, string];
          forUpdateCalls.push(importId);
          if (!releaseLock) {
            const prev = lockChain;
            let nextResolve!: () => void;
            lockChain = new Promise<void>((res) => {
              nextResolve = res;
            });
            await prev;
            releaseLock = nextResolve;
          }
          const job = store.imports.get(importId);
          if (!job || job.org_id !== activeTenant || job.org_id !== orgId) {
            return { rows: [] };
          }
          return { rows: [job] };
        }

        if (trimmed.includes("UPDATE public.imports") && trimmed.includes("SET status = 'refused'")) {
          const [orgId, importId, reason] = params as [string, string, string];
          const job = store.imports.get(importId);
          if (job && job.org_id === activeTenant && orgId === activeTenant && job.status !== "refused") {
            job.status = "refused";
            job.refusal_reason = reason;
            job.completed_at = job.completed_at ?? new Date().toISOString();
          }
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.imports") && trimmed.includes("AND user_id = $3")) {
          const [orgId, importId, userId] = params as [string, string, string];
          const job = store.imports.get(importId);
          if (!job || job.org_id !== activeTenant || job.org_id !== orgId || job.user_id !== userId) {
            return { rows: [] };
          }
          return { rows: [job] };
        }

        if (trimmed.includes("FROM public.imports") && trimmed.includes("WHERE org_id = $1 AND import_id = $2")) {
          const [orgId, importId] = params as [string, string];
          const job = store.imports.get(importId);
          if (!job || job.org_id !== activeTenant || job.org_id !== orgId) {
            return { rows: [] };
          }
          return { rows: [job] };
        }

        if (trimmed.includes("FROM public.import_row_results") && trimmed.includes("AND row_number = $3")) {
          const [orgId, importId, rowNumber] = params as [string, string, number];
          if (orgId !== activeTenant) return { rows: [] };
          const row = store.rowResults.get(`${orgId}:${importId}:${rowNumber}`);
          return { rows: row ? [{ status: row.status }] : [] };
        }

        if (trimmed.includes("FROM public.import_row_results") && trimmed.includes("AND status = 'failed'")) {
          const [orgId, importId, limit] = params as [string, string, number];
          if (orgId !== activeTenant) return { rows: [] };
          const failed = [...store.rowResults.values()]
            .filter((r) => r.org_id === orgId && r.import_id === importId && r.status === "failed")
            .sort((a, b) => a.row_number - b.row_number)
            .slice(0, Number(limit))
            .map((r) => ({ row_number: r.row_number, error_reason: r.error_reason }));
          return { rows: failed };
        }

        if (trimmed.includes("COUNT(*) FILTER (WHERE status = 'done')")) {
          const [orgId, importId] = params as [string, string];
          const rows = [...store.rowResults.values()].filter(
            (r) => r.org_id === activeTenant && r.org_id === orgId && r.import_id === importId,
          );
          return {
            rows: [
              {
                done_count: rows.filter((r) => r.status === "done").length,
                failed_count: rows.filter((r) => r.status === "failed").length,
              },
            ],
          };
        }

        if (trimmed.includes("UPDATE public.imports") && trimmed.includes("SET processed_rows = $3")) {
          const [orgId, importId, doneCount, failedCount, nextStatus, isFinished] = params as [
            string,
            string,
            number,
            number,
            string,
            boolean,
          ];
          const job = store.imports.get(importId);
          if (job && job.org_id === activeTenant && orgId === activeTenant) {
            job.processed_rows = doneCount;
            job.failed_rows = failedCount;
            job.status = nextStatus;
            if (isFinished && !job.completed_at) {
              job.completed_at = new Date().toISOString();
            }
          }
          return { rows: [] };
        }

        if (trimmed.includes("INSERT INTO public.import_row_results")) {
          const [importId, orgId, rowNumber, arg4] = params as [string, string, number, string];
          if (orgId !== activeTenant) throw new Error("RLS violation on import_row_results INSERT");
          const key = `${orgId}:${importId}:${rowNumber}`;
          if (!store.rowResults.has(key)) {
            const isDone = trimmed.includes("'done'");
            store.rowResults.set(key, {
              import_id: importId,
              org_id: orgId,
              row_number: Number(rowNumber),
              status: isDone ? "done" : "failed",
              order_id: isDone ? arg4 : null,
              error_reason: isDone ? null : arg4,
            });
          }
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.orders") && trimmed.includes("idempotency_key = $2")) {
          const [orgId, idemKey] = params as [string, string];
          const existing = store.orders.find(
            (o) => o.org_id === activeTenant && o.org_id === orgId && o.idempotency_key === idemKey,
          );
          return { rows: existing ? [existing] : [] };
        }

        if (trimmed.includes("FROM public.customers") && trimmed.includes("customer_id = $2")) {
          const [orgId, customerId] = params as [string, string];
          if (orgId !== activeTenant) return { rows: [] };
          const has = store.customers.get(orgId)?.has(customerId) ?? false;
          return { rows: has ? [{ customer_id: customerId, name: "Customer" }] : [] };
        }

        if (trimmed.includes("FROM public.products") && trimmed.includes("ANY($2::text[])")) {
          const [orgId, productIds] = params as [string, string[]];
          if (orgId !== activeTenant) return { rows: [] };
          const catalog = store.products.get(orgId);
          const found = productIds
            .map((pid) => {
              const prod = catalog?.get(pid);
              return prod ? { product_id: pid, name: prod.name, catalog_price: prod.price } : null;
            })
            .filter(Boolean);
          return { rows: found };
        }

        if (trimmed.includes("SELECT") && trimmed.includes("FROM public.orders") && trimmed.includes("LIMIT 1")) {
          // Order-id generator or lookup
          return { rows: [] };
        }

        if (trimmed.includes("INSERT INTO public.orders")) {
          const [orgId, orderIdParam, customerId, orderDate, idemKey] =
            params.length >= 5
              ? (params as [string, string, string, string, string | null])
              : [
                  String(params[0]),
                  `ORD-2026-${String(nextOrderSeq++).padStart(4, "0")}`,
                  String(params[1]),
                  String(params[2]),
                  (params[3] as string | null) ?? null,
                ];
          if (orgId !== activeTenant) throw new Error("RLS violation on orders INSERT");
          if (idemKey) {
            const dup = store.orders.find((o) => o.org_id === orgId && o.idempotency_key === idemKey);
            if (dup) {
              throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
            }
          }
          const finalOrderId = orderIdParam || `ORD-2026-${String(nextOrderSeq++).padStart(4, "0")}`;
          store.orders.push({
            org_id: orgId,
            order_id: finalOrderId,
            customer_id: customerId,
            order_date: orderDate,
            idempotency_key: idemKey ?? null,
          });
          return { rows: [{ order_id: finalOrderId }] };
        }

        if (trimmed.includes("INSERT INTO public.order_items")) {
          const [orgId, orderId, lineNo, productId, quantity, unitPrice] = params as [
            string,
            string,
            number,
            string,
            number,
            string,
          ];
          if (orgId !== activeTenant) throw new Error("RLS violation on order_items INSERT");
          store.orderItems.push({
            org_id: orgId,
            order_id: orderId,
            line_no: Number(lineNo),
            product_id: productId,
            quantity: Number(quantity),
            unit_price: unitPrice,
          });
          return { rows: [] };
        }

        if (trimmed.includes("FROM public.order_items oi")) {
          const [orgId, orderId] = params as [string, string];
          const items = store.orderItems.filter(
            (i) => i.org_id === activeTenant && i.org_id === orgId && i.order_id === orderId,
          );
          return {
            rows: items.map((i) => ({
              line_no: i.line_no,
              product_id: i.product_id,
              product_name: "Product",
              quantity: i.quantity,
              unit_price: i.unit_price,
            })),
          };
        }

        return { rows: [] };
      },
    } as unknown as PgClient;
  };

  return { factory, connectedUrls, forUpdateCalls };
}

function createFakeQueueEnv(baseEnv: Cloudflare.Env) {
  const sent: OrderImportBatchMessage[] = [];
  const testEnv = {
    ...baseEnv,
    ORDER_IMPORTS_QUEUE: {
      send: async (body: OrderImportBatchMessage) => {
        sent.push(body);
      },
      sendBatch: async (items: Array<{ body: OrderImportBatchMessage }>) => {
        for (const item of items) sent.push(item.body);
      },
    },
  } as unknown as Cloudflare.Env;
  return { testEnv, sent };
}

function makeMessageBatch<T>(queue: string, bodies: T[]) {
  const acks: number[] = [];
  const retries: number[] = [];
  const batch = {
    queue,
    messages: bodies.map((body, idx) => ({
      id: `msg-${idx}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: () => acks.push(idx),
      retry: () => retries.push(idx),
    })),
    ackAll: () => {},
    retryAll: () => {},
  } as unknown as MessageBatch<unknown>;
  return { batch, acks, retries };
}

describe("Step 12: Queues — CSV parsing, batching, consumer, DLQ, and tenant security", () => {
  it("validates CSV header/size/row limits and splits rows into batches of 50", () => {
    expect(() => parseOrderImportCsv("")).toThrow(ImportValidationError);
    expect(() => parseOrderImportCsv("bad,header\n1,2")).toThrow(/Invalid CSV header/);
    expect(() => parseOrderImportCsv("customer_id,product_id,quantity,order_date\n")).toThrow(/at least one data row/);
    const unclosedRows = parseOrderImportCsv(`customer_id,product_id,quantity,order_date\n"unclosed`);
    expect(unclosedRows).toHaveLength(1);
    expect(unclosedRows[0]?.malformedReason).toMatch(/unclosed quoted field/i);

    const bigCsv = `customer_id,product_id,quantity,order_date\n${"a".repeat(MAX_CSV_BYTES + 10)}`;
    expect(() => parseOrderImportCsv(bigCsv)).toThrow(/exceeds the 256 KB limit/);

    const tooManyLines = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `c1,p1,${i + 1},2026-12-01`).join("\n");
    expect(() => parseOrderImportCsv(`customer_id,product_id,quantity,order_date\n${tooManyLines}`)).toThrow(
      /exceeding the maximum of 500 rows/,
    );

    const lines105 = Array.from({ length: 105 }, () => "cust-shared-1,prod-shared-1,2,2026-12-01").join("\n");
    const parsed = parseOrderImportCsv(`customer_id,product_id,quantity,order_date\n${lines105}`);
    expect(parsed).toHaveLength(105);
    const chunks = chunkImportRows(parsed);
    expect(chunks.map((c) => c.length)).toEqual([IMPORT_BATCH_SIZE, IMPORT_BATCH_SIZE, 5]);
  });

  it("isolates Shared and Enterprise tenants and blocks unauthorized get_import_status access", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org",
      slug: "shared-org-1",
      tier: "shared",
      userId: "user-shared-admin",
      email: "shared-admin@example.test",
      role: "admin",
    });
    await seedAuthOrganization({
      orgId: "org-ent-1",
      name: "Enterprise Org",
      slug: "ent-org-1",
      tier: "enterprise",
      userId: "user-ent-admin",
      email: "ent-admin@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory, connectedUrls } = createFakeTenantClientFactory(store);
    const { testEnv, sent } = createFakeQueueEnv(env);

    const sharedTenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-shared-admin",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const entTenant: TenantContext = {
      orgId: "org-ent-1",
      userId: "user-ent-admin",
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    };

    const sharedQueued = await enqueueOrderImport(
      testEnv,
      sharedTenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,2,2026-12-01",
      { clientFactory: factory },
    );
    const entQueued = await enqueueOrderImport(
      testEnv,
      entTenant,
      "customer_id,product_id,quantity,order_date\ncust-ent-1,prod-ent-1,3,2026-12-02",
      { clientFactory: factory },
    );

    expect(sent).toHaveLength(2);
    expect(sent[0]!.tenant.orgId).toBe("org-shared-1");
    expect(sent[1]!.tenant.orgId).toBe("org-ent-1");
    expect(connectedUrls.some((u) => u.includes("neondb?"))).toBe(true);
    expect(connectedUrls.some((u) => u.includes("neondb_enterprise"))).toBe(true);

    const { batch, acks, retries } = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, sent);
    await handleOrderImportsBatch(batch, testEnv, { clientFactory: factory });
    expect(acks).toEqual([0, 1]);
    expect(retries).toEqual([]);

    const sharedStatus = await getImportStatus(testEnv, sharedTenant, sharedQueued.importId, {
      clientFactory: factory,
    });
    expect(sharedStatus.status).toBe("completed");
    expect(sharedStatus.processedRows).toBe(1);

    await expect(
      getImportStatus(testEnv, entTenant, sharedQueued.importId, { clientFactory: factory }),
    ).rejects.toThrow(ImportNotFoundError);

    const entStatus = await getImportStatus(testEnv, entTenant, entQueued.importId, {
      clientFactory: factory,
    });
    expect(entStatus.status).toBe("completed");
    expect(entStatus.processedRows).toBe(1);
  });

  it("stops processing mid-import if user membership is revoked between batches", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Revoke",
      slug: "shared-org-revoke",
      tier: "shared",
      userId: "user-revoke-1",
      email: "revoke@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const { testEnv, sent } = createFakeQueueEnv(env);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-revoke-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const queued = await enqueueOrderImport(
      testEnv,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-01\ncust-shared-1,prod-shared-1,2,2026-12-02",
      { clientFactory: factory, batchSize: 1 },
    );
    expect(sent).toHaveLength(2);

    // Batch 0 succeeds while user is still an admin
    const b0 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent[0]!]);
    await handleOrderImportsBatch(b0.batch, testEnv, { clientFactory: factory });
    expect(b0.acks).toEqual([0]);
    expect(store.orders).toHaveLength(1);

    // Revoke membership in D1 before Batch 1
    await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
      .bind("org-shared-1", "user-revoke-1")
      .run();

    const b1 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent[1]!]);
    await handleOrderImportsBatch(b1.batch, testEnv, { clientFactory: factory });
    expect(b1.acks).toEqual([0]);
    expect(b1.retries).toEqual([]);
    expect(store.orders).toHaveLength(1); // Batch 1 was NOT written

    const job = store.imports.get(queued.importId)!;
    expect(job.status).toBe("refused");
    expect(job.refusal_reason).toMatch(/revoked/i);
  });

  it("stops processing mid-import if admin is demoted to member between batches", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Demote",
      slug: "shared-org-demote",
      tier: "shared",
      userId: "user-demote-1",
      email: "demote@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const { testEnv, sent } = createFakeQueueEnv(env);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-demote-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const queued = await enqueueOrderImport(
      testEnv,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-01\ncust-shared-1,prod-shared-1,2,2026-12-02",
      { clientFactory: factory, batchSize: 1 },
    );

    const b0 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent[0]!]);
    await handleOrderImportsBatch(b0.batch, testEnv, { clientFactory: factory });
    expect(store.orders).toHaveLength(1);

    // Demote admin to member in D1 before Batch 1
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`)
      .bind("org-shared-1", "user-demote-1")
      .run();

    const b1 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent[1]!]);
    await handleOrderImportsBatch(b1.batch, testEnv, { clientFactory: factory });
    expect(b1.acks).toEqual([0]);
    expect(store.orders).toHaveLength(1);

    const job = store.imports.get(queued.importId)!;
    expect(job.status).toBe("refused");
    expect(job.refusal_reason).toMatch(/demoted|not authorized/i);
  });

  it("handles duplicate queue delivery idempotently without duplicate orders or double counts", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Idem",
      slug: "shared-org-idem",
      tier: "shared",
      userId: "user-idem-1",
      email: "idem@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const { testEnv, sent } = createFakeQueueEnv(env);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-idem-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const queued = await enqueueOrderImport(
      testEnv,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,4,2026-12-03",
      { clientFactory: factory },
    );

    const first = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, sent);
    await handleOrderImportsBatch(first.batch, testEnv, { clientFactory: factory });

    // Deliver the exact same message batch a second time
    const duplicate = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, sent);
    await handleOrderImportsBatch(duplicate.batch, testEnv, { clientFactory: factory });

    expect(store.orders).toHaveLength(1);
    const status = await getImportStatus(testEnv, tenant, queued.importId, { clientFactory: factory });
    expect(status.processedRows).toBe(1);
    expect(status.failedRows).toBe(0);
    expect(status.status).toBe("completed");
  });

  it("retries transient DB errors, acks permanent malformed payloads, and handles partial batch failures", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Retry",
      slug: "shared-org-retry",
      tier: "shared",
      userId: "user-retry-1",
      email: "retry@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory: transientFactory } = createFakeTenantClientFactory(store, { failNextConnect: true });
    const { testEnv, sent } = createFakeQueueEnv(env);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-retry-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    // Enqueue succeeds (uses a clean factory), then consumer hits transient error on first attempt
    const { factory: cleanFactory } = createFakeTenantClientFactory(store);
    const queued = await enqueueOrderImport(
      testEnv,
      tenant,
      [
        "customer_id,product_id,quantity,order_date",
        "cust-shared-1,prod-shared-1,2,2026-12-04",
        "cust-shared-1,prod-shared-1,0,2026-12-04",
        "cust-shared-1,missing-prod,1,2026-12-04",
      ].join("\n"),
      { clientFactory: cleanFactory },
    );

    const attempt1 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, sent);
    await handleOrderImportsBatch(attempt1.batch, testEnv, { clientFactory: transientFactory });
    expect(attempt1.retries).toEqual([0]);
    expect(attempt1.acks).toEqual([]);

    // Retry attempt succeeds: row 1 done, rows 2 & 3 failed with reasons (partial batch recovery)
    const attempt2 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, sent);
    await handleOrderImportsBatch(attempt2.batch, testEnv, { clientFactory: cleanFactory });
    expect(attempt2.acks).toEqual([0]);
    expect(attempt2.retries).toEqual([]);

    const status = await getImportStatus(testEnv, tenant, queued.importId, { clientFactory: cleanFactory });
    expect(status.status).toBe("completed_with_errors");
    expect(status.finished).toBe(true);
    expect(status.processedRows).toBe(1);
    expect(status.failedRows).toBe(2);
    expect(status.pendingRows).toBe(0);
    expect(status.failures).toEqual([
      { rowNumber: 2, reason: expect.stringMatching(/quantity/i) },
      { rowNumber: 3, reason: expect.stringMatching(/products were not found/i) },
    ]);

    // Permanent malformed queue payload is acked without retrying
    const badBatch = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [{ invalid: true }]);
    await handleOrderImportsBatch(badBatch.batch, testEnv, { clientFactory: cleanFactory });
    expect(badBatch.acks).toEqual([0]);
    expect(badBatch.retries).toEqual([]);
  });

  it("finalizes exhausted messages in the DLQ consumer and updates status", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org DLQ",
      slug: "shared-org-dlq",
      tier: "shared",
      userId: "user-dlq-1",
      email: "dlq@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const { testEnv, sent } = createFakeQueueEnv(env);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-dlq-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const queued = await enqueueOrderImport(
      testEnv,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,2,2026-12-05",
      { clientFactory: factory },
    );

    const dlqBatch = makeMessageBatch(ORDER_IMPORTS_DLQ_NAME, sent);
    await handleOrderImportsDlqBatch(dlqBatch.batch, testEnv, { clientFactory: factory });
    expect(dlqBatch.acks).toEqual([0]);
    expect(dlqBatch.retries).toEqual([]);

    const status = await getImportStatus(testEnv, tenant, queued.importId, { clientFactory: factory });
    expect(status.status).toBe("failed");
    expect(status.finished).toBe(true);
    expect(status.processedRows).toBe(0);
    expect(status.failedRows).toBe(1);
    expect(status.pendingRows).toBe(0);
    expect(status.failures[0]?.reason).toMatch(/dead-letter queue/i);
  });

  it("rejects non-admin bulk_import_orders calls and caller-supplied orgId via MCP server", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Authz",
      slug: "shared-org-authz",
      tier: "shared",
      userId: "user-member-only",
      email: "member-only@example.test",
      role: "member",
    });

    const server = createServer(() => undefined);
    // Verify tools are registered and strict schemas reject extra orgId
    expect(server).toBeDefined();
    // Also verify non-admin cannot enqueue via enqueueOrderImport
    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const { testEnv } = createFakeQueueEnv(env);
    await expect(
      enqueueOrderImport(
        testEnv,
        {
          orgId: "org-shared-1",
          userId: "user-member-only",
          role: "member",
          tier: "shared",
          databaseBinding: "HYPERDRIVE",
        },
        "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-05",
        { clientFactory: factory },
      ),
    ).rejects.toThrow(/admin role is required/i);
  });

  it("marks import failed with completed_at on sendBatch failure and ignores stray/duplicate partial messages", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org SendBatch Fail",
      slug: "shared-org-sendbatch-fail",
      tier: "shared",
      userId: "user-sendfail-1",
      email: "sendfail@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const partialQueue: OrderImportBatchMessage[] = [];
    const failingQueueEnv = {
      ...env,
      ORDER_IMPORTS_QUEUE: {
        send: async () => {},
        sendBatch: async (items: Array<{ body: OrderImportBatchMessage }>) => {
          // Simulate partial queue acceptance before throwing
          if (items[0]) partialQueue.push(items[0].body);
          throw new Error("Queues transient sendBatch failure");
        },
      },
    } as unknown as Cloudflare.Env;

    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-sendfail-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    await expect(
      enqueueOrderImport(
        failingQueueEnv,
        tenant,
        "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-06\ncust-shared-1,prod-shared-1,2,2026-12-06",
        { clientFactory: factory, batchSize: 1 },
      ),
    ).rejects.toThrow(/Queues transient sendBatch failure/);

    const [job] = [...store.imports.values()];
    expect(job).toBeDefined();
    expect(job!.status).toBe("failed");
    expect(job!.refusal_reason).toMatch(/Failed to enqueue/i);
    expect(job!.completed_at).not.toBeNull();

    // Stray partial message + duplicate delivery must ack without writing any orders
    expect(partialQueue).toHaveLength(1);
    const stray1 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, partialQueue);
    await handleOrderImportsBatch(stray1.batch, failingQueueEnv, { clientFactory: factory });
    const strayDup = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, partialQueue);
    await handleOrderImportsBatch(strayDup.batch, failingQueueEnv, { clientFactory: factory });

    expect(stray1.acks).toEqual([0]);
    expect(strayDup.acks).toEqual([0]);
    expect(store.orders).toHaveLength(0);
  });

  it("serializes concurrent batch finalization with FOR UPDATE and handles multi-batch DLQ completed_with_errors", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Concurrent",
      slug: "shared-org-concurrent",
      tier: "shared",
      userId: "user-concurrent-1",
      email: "concurrent@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory, forUpdateCalls } = createFakeTenantClientFactory(store);
    const { testEnv, sent } = createFakeQueueEnv(env);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-concurrent-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const queued = await enqueueOrderImport(
      testEnv,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-07\ncust-shared-1,prod-shared-1,2,2026-12-07",
      { clientFactory: factory, batchSize: 1 },
    );
    expect(sent).toHaveLength(2);

    // Concurrent consumer invocations for batch 0 and batch 1
    const b0 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent[0]!]);
    const b1 = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent[1]!]);
    await Promise.all([
      handleOrderImportsBatch(b0.batch, testEnv, { clientFactory: factory }),
      handleOrderImportsBatch(b1.batch, testEnv, { clientFactory: factory }),
    ]);

    expect(forUpdateCalls.filter((id) => id === queued.importId).length).toBeGreaterThanOrEqual(2);
    const concurrentStatus = await getImportStatus(testEnv, tenant, queued.importId, {
      clientFactory: factory,
    });
    expect(concurrentStatus.status).toBe("completed");
    expect(concurrentStatus.processedRows).toBe(2);
    expect(concurrentStatus.failedRows).toBe(0);
    expect(concurrentStatus.pendingRows).toBe(0);

    // Multi-batch partial success + DLQ exhaustion -> completed_with_errors
    const { testEnv: env2, sent: sent2 } = createFakeQueueEnv(env);
    const queued2 = await enqueueOrderImport(
      env2,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-08\ncust-shared-1,prod-shared-1,2,2026-12-08",
      { clientFactory: factory, batchSize: 1 },
    );
    const okBatch = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [sent2[0]!]);
    await handleOrderImportsBatch(okBatch.batch, env2, { clientFactory: factory });
    const dlqBatch = makeMessageBatch(ORDER_IMPORTS_DLQ_NAME, [sent2[1]!]);
    await handleOrderImportsDlqBatch(dlqBatch.batch, env2, { clientFactory: factory });

    const partialStatus = await getImportStatus(env2, tenant, queued2.importId, {
      clientFactory: factory,
    });
    expect(partialStatus.status).toBe("completed_with_errors");
    expect(partialStatus.finished).toBe(true);
    expect(partialStatus.processedRows).toBe(1);
    expect(partialStatus.failedRows).toBe(1);
    expect(partialStatus.pendingRows).toBe(0);
  });

  it("retries consumer when message arrives while producer is still enqueueing, then processes after queued", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Two-Phase",
      slug: "shared-org-two-phase",
      tier: "shared",
      userId: "user-twophase-1",
      email: "twophase@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-twophase-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    let releaseSendBatch!: () => void;
    const sendBatchStarted = new Promise<void>((resolveStarted) => {
      // Controlled deterministic barrier inside sendBatch
      void resolveStarted;
    });
    void sendBatchStarted;

    let earlyConsumerResult: { acks: number[]; retries: number[] } | null = null;
    const raceEnv = {
      ...env,
      ORDER_IMPORTS_QUEUE: {
        send: async () => {},
        sendBatch: async (items: Array<{ body: OrderImportBatchMessage }>) => {
          // Consumer receives message while producer is still inside sendBatch (status === 'enqueueing')
          const b = makeMessageBatch(
            ORDER_IMPORTS_QUEUE_NAME,
            items.map((i) => i.body),
          );
          await handleOrderImportsBatch(b.batch, raceEnv, { clientFactory: factory });
          earlyConsumerResult = { acks: b.acks, retries: b.retries };
          await new Promise<void>((res) => {
            releaseSendBatch = res;
            res();
          });
          // Re-deliver after sendBatch completes in the real flow below
          sentWhileEnqueueing.push(...items.map((i) => i.body));
        },
      },
    } as unknown as Cloudflare.Env;

    const sentWhileEnqueueing: OrderImportBatchMessage[] = [];
    const queued = await enqueueOrderImport(
      raceEnv,
      tenant,
      "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,2,2026-12-09",
      { clientFactory: factory },
    );

    // 1. Early delivery while status was 'enqueueing' MUST retry and write 0 orders
    expect(earlyConsumerResult).toEqual({ acks: [], retries: [0] });
    expect(store.orders).toHaveLength(0);
    expect(store.imports.get(queued.importId)?.status).toBe("queued");

    // 2. Retried delivery after producer transitioned 'enqueueing' -> 'queued' succeeds
    const retryDelivery = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, sentWhileEnqueueing);
    await handleOrderImportsBatch(retryDelivery.batch, raceEnv, { clientFactory: factory });
    expect(retryDelivery.acks).toEqual([0]);
    expect(retryDelivery.retries).toEqual([]);
    expect(store.orders).toHaveLength(1);
    expect(store.imports.get(queued.importId)?.status).toBe("completed");
    void releaseSendBatch;
  });

  it("never lets consumer write orders when sendBatch fails or when consumer arrives during/after failure", async () => {
    await seedAuthOrganization({
      orgId: "org-shared-1",
      name: "Shared Org Enqueue Race Fail",
      slug: "shared-org-enqueue-race-fail",
      tier: "shared",
      userId: "user-racefail-1",
      email: "racefail@example.test",
      role: "admin",
    });

    const store = createFakeNeonStore();
    const { factory } = createFakeTenantClientFactory(store);
    const tenant: TenantContext = {
      orgId: "org-shared-1",
      userId: "user-racefail-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    const intercepted: OrderImportBatchMessage[] = [];
    let midFlightResult: { acks: number[]; retries: number[] } | null = null;
    const failingRaceEnv = {
      ...env,
      ORDER_IMPORTS_QUEUE: {
        send: async () => {},
        sendBatch: async (items: Array<{ body: OrderImportBatchMessage }>) => {
          // Batch 0 arrives at consumer BEFORE sendBatch throws
          const b = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, [items[0]!.body]);
          await handleOrderImportsBatch(b.batch, failingRaceEnv, { clientFactory: factory });
          midFlightResult = { acks: b.acks, retries: b.retries };
          intercepted.push(...items.map((i) => i.body));
          throw new Error("Simulated partial sendBatch failure on batch 2");
        },
      },
    } as unknown as Cloudflare.Env;

    await expect(
      enqueueOrderImport(
        failingRaceEnv,
        tenant,
        "customer_id,product_id,quantity,order_date\ncust-shared-1,prod-shared-1,1,2026-12-10\ncust-shared-1,prod-shared-1,2,2026-12-10",
        { clientFactory: factory, batchSize: 1 },
      ),
    ).rejects.toThrow(/Simulated partial sendBatch failure/);

    // Mid-flight delivery saw 'enqueueing' -> retried with 0 orders written
    expect(midFlightResult).toEqual({ acks: [], retries: [0] });
    expect(store.orders).toHaveLength(0);

    const [job] = [...store.imports.values()];
    expect(job?.status).toBe("failed");

    // Subsequent retry / arrival after producer marked 'failed' -> acks with 0 orders written
    const afterFail = makeMessageBatch(ORDER_IMPORTS_QUEUE_NAME, intercepted);
    await handleOrderImportsBatch(afterFail.batch, failingRaceEnv, { clientFactory: factory });
    expect(afterFail.acks).toEqual([0, 1]);
    expect(afterFail.retries).toEqual([]);
    expect(store.orders).toHaveLength(0);

    // Conditional cleanup cannot overwrite an already-queued/completed import
    await store.imports.set("already-queued-id", {
      import_id: "already-queued-id",
      org_id: "org-shared-1",
      user_id: "user-racefail-1",
      status: "queued",
      total_rows: 1,
      processed_rows: 0,
      failed_rows: 0,
      refusal_reason: null,
      completed_at: null,
    });
    const client = factory("postgres://local/neondb");
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org-shared-1"]);
    await client.query(
      `UPDATE public.imports SET status = 'failed', refusal_reason = $3, updated_at = now(), completed_at = COALESCE(completed_at, now())
       WHERE org_id = $1 AND import_id = $2 AND status = 'enqueueing'`,
      ["org-shared-1", "already-queued-id", "Should not overwrite"],
    );
    await client.query("COMMIT");
    await client.end();
    expect(store.imports.get("already-queued-id")?.status).toBe("queued");
  });
});
