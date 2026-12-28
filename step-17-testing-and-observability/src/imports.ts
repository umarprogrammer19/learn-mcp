import { z } from "zod";
import { forTenant, type HyperdriveEnv, type TenantClientFactory } from "./db";
import { emitStructuredLog } from "./observability";
import { runCreateOrder, SalesInputError } from "./sales-queries";
import {
  resolveVerifiedTenantContext,
  type TenantContext,
  type TenantDatabaseBinding,
  type TenantEnvelope,
  type TenantTier,
} from "./tenant";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-17-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-17-order-imports-dlq";
export const MAX_CSV_BYTES = 256 * 1024;
export const MAX_IMPORT_ROWS = 500;
export const IMPORT_BATCH_SIZE = 50;
export const MAX_FAILURE_DETAILS = 25;

const EXPECTED_HEADERS = ["customer_id", "product_id", "quantity", "order_date"] as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class ImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportValidationError";
  }
}

export class ImportNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportNotFoundError";
  }
}

export interface ParsedImportRow {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantityRaw: string;
  orderDateRaw: string;
  malformedReason?: string;
}

export interface OrderImportBatchMessage {
  tenant: TenantEnvelope;
  importId: string;
  batchIndex: number;
  rows: ParsedImportRow[];
}

const ParsedImportRowSchema = z.object({
  rowNumber: z.number().int().min(1),
  customerId: z.string(),
  productId: z.string(),
  quantityRaw: z.string(),
  orderDateRaw: z.string(),
  malformedReason: z.string().optional(),
});

const OrderImportBatchMessageSchema = z.object({
  tenant: z.object({
    orgId: z.string().min(1).max(128),
    userId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(128),
  }),
  importId: z.string().min(1).max(128),
  batchIndex: z.number().int().min(0),
  rows: z.array(ParsedImportRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});

export interface ImportFailureDetail {
  rowNumber: number;
  reason: string;
}

export interface ImportStatusResult {
  importId: string;
  orgId: string;
  status: string;
  totalRows: number;
  processedRows: number;
  failedRows: number;
  pendingRows: number;
  finished: boolean;
  refusalReason: string | null;
  failures: ImportFailureDetail[];
  truncatedFailureCount: number;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (inQuotes) {
    throw new ImportValidationError("Malformed CSV: unclosed quoted field.");
  }
  fields.push(current.trim());
  return fields;
}

export function parseOrderImportCsv(csvText: string): ParsedImportRow[] {
  const trimmed = csvText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw new ImportValidationError("CSV input is empty.");
  }
  const byteLength = new TextEncoder().encode(trimmed).byteLength;
  if (byteLength > MAX_CSV_BYTES) {
    throw new ImportValidationError(
      `CSV exceeds the ${MAX_CSV_BYTES / 1024} KB limit (${byteLength} bytes). Keep inline CSVs small; larger files will use MCP File Uploads once supported.`,
    );
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new ImportValidationError(
      "CSV must include a header row (customer_id,product_id,quantity,order_date) and at least one data row.",
    );
  }

  const headerFields = parseCsvLine(lines[0]!).map((h) => h.toLowerCase());
  if (
    headerFields.length !== EXPECTED_HEADERS.length ||
    EXPECTED_HEADERS.some((expected, idx) => headerFields[idx] !== expected)
  ) {
    throw new ImportValidationError(
      `Invalid CSV header. Expected: ${EXPECTED_HEADERS.join(",")}`,
    );
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `CSV has ${dataLines.length} rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per import.`,
    );
  }

  const rows: ParsedImportRow[] = [];
  for (let i = 0; i < dataLines.length; i++) {
    const rowNumber = i + 1;
    try {
      const fields = parseCsvLine(dataLines[i]!);
      if (fields.length !== EXPECTED_HEADERS.length) {
        rows.push({
          rowNumber,
          customerId: fields[0] ?? "",
          productId: fields[1] ?? "",
          quantityRaw: fields[2] ?? "",
          orderDateRaw: fields[3] ?? "",
          malformedReason: `Expected ${EXPECTED_HEADERS.length} columns, got ${fields.length}.`,
        });
        continue;
      }
      rows.push({
        rowNumber,
        customerId: fields[0] ?? "",
        productId: fields[1] ?? "",
        quantityRaw: fields[2] ?? "",
        orderDateRaw: fields[3] ?? "",
      });
    } catch (error) {
      rows.push({
        rowNumber,
        customerId: "",
        productId: "",
        quantityRaw: "",
        orderDateRaw: "",
        malformedReason: error instanceof Error ? error.message : "Malformed CSV row.",
      });
    }
  }
  return rows;
}

export function chunkImportRows<T>(items: readonly T[], batchSize = IMPORT_BATCH_SIZE): T[][] {
  if (batchSize < 1) {
    throw new RangeError("batchSize must be at least 1.");
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    chunks.push(items.slice(i, i + batchSize));
  }
  return chunks;
}

export interface EnqueueOrderImportOptions {
  clientFactory?: TenantClientFactory;
  batchSize?: number;
}

export async function enqueueOrderImport(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  csvText: string,
  options?: EnqueueOrderImportOptions,
) {
  if (tenant.role !== "admin") {
    throw new ImportValidationError("Forbidden: admin role is required to start bulk order imports.");
  }
  const rows = parseOrderImportCsv(csvText);
  const batchSize = options?.batchSize ?? IMPORT_BATCH_SIZE;
  const batches = chunkImportRows(rows, batchSize);
  const importId = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  await forTenant(
    env,
    tenant,
    async (execute) => {
      await execute(
        `INSERT INTO public.imports (import_id, org_id, user_id, status, total_rows)
         VALUES ($1, $2, $3, 'enqueueing', $4)`,
        [importId, tenant.orgId, tenant.userId, rows.length],
      );
    },
    options?.clientFactory,
  );

  const batchMessages: Array<{ body: OrderImportBatchMessage }> = batches.map(
    (rowsBatch, batchIndex) => ({
      body: {
        tenant: {
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId,
        },
        importId,
        batchIndex,
        rows: rowsBatch,
      },
    }),
  );

  try {
    await env.ORDER_IMPORTS_QUEUE.sendBatch(batchMessages);
    await forTenant(
      env,
      tenant,
      async (execute) => {
        await execute(
          `UPDATE public.imports
           SET status = 'queued',
               updated_at = now()
           WHERE org_id = $1 AND import_id = $2 AND status = 'enqueueing'`,
          [tenant.orgId, importId],
        );
      },
      options?.clientFactory,
    );
  } catch (enqueueError) {
    try {
      await forTenant(
        env,
        tenant,
        async (execute) => {
          await execute(
            `UPDATE public.imports
             SET status = 'failed',
                 refusal_reason = $3,
                 updated_at = now(),
                 completed_at = COALESCE(completed_at, now())
             WHERE org_id = $1 AND import_id = $2 AND status = 'enqueueing'`,
            [tenant.orgId, importId, "Failed to enqueue import batches."],
          );
        },
        options?.clientFactory,
      );
    } catch (cleanupError) {
      emitStructuredLog("error", "imports.enqueue_cleanup_failed", {
        env,
        trace: { orgId: tenant.orgId, userId: tenant.userId },
        error: cleanupError,
        attrs: { importId },
      });
    }
    throw enqueueError;
  }

  return {
    importId,
    orgId: tenant.orgId,
    status: "queued" as const,
    totalRows: rows.length,
    batchCount: batches.length,
    batchSize,
  };
}

function validateParsedRow(row: ParsedImportRow): {
  customerId: string;
  productId: string;
  quantity: number;
  orderDate: string;
} {
  if (row.malformedReason) {
    throw new SalesInputError(row.malformedReason);
  }
  const customerId = row.customerId.trim();
  const productId = row.productId.trim();
  const quantityRaw = row.quantityRaw.trim();
  const orderDate = row.orderDateRaw.trim();

  if (!customerId) {
    throw new SalesInputError("customer_id is required.");
  }
  if (!productId) {
    throw new SalesInputError("product_id is required.");
  }
  if (!/^\d+$/.test(quantityRaw)) {
    throw new SalesInputError(`Invalid quantity '${quantityRaw}'; must be an integer between 1 and 1000.`);
  }
  const quantity = Number(quantityRaw);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
    throw new SalesInputError(`Invalid quantity '${quantityRaw}'; must be an integer between 1 and 1000.`);
  }
  if (!DATE_PATTERN.test(orderDate)) {
    throw new SalesInputError(`Invalid order_date '${orderDate}'; expected YYYY-MM-DD.`);
  }
  const parsedDate = new Date(`${orderDate}T00:00:00Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== orderDate) {
    throw new SalesInputError(`Invalid calendar order_date '${orderDate}'.`);
  }

  return { customerId, productId, quantity, orderDate };
}

async function resolveOrgRoutingForSystemUpdate(
  env: Cloudflare.Env,
  orgId: string,
): Promise<Pick<TenantContext, "orgId" | "tier" | "databaseBinding"> | null> {
  const row = await env.DB.prepare(
    `SELECT t.org_id AS orgId, t.tier AS tier, t.database_binding AS databaseBinding, t.status AS status
     FROM tenants t
     WHERE t.org_id = ?
     LIMIT 1`,
  )
    .bind(orgId)
    .first<{ orgId: string; tier: string; databaseBinding: string; status: string }>();

  if (!row || row.orgId !== orgId || row.status !== "active") return null;
  if (row.tier !== "shared" && row.tier !== "enterprise") return null;
  if (row.databaseBinding !== "HYPERDRIVE" && row.databaseBinding !== "HYPERDRIVE_ENTERPRISE") return null;
  return {
    orgId: row.orgId,
    tier: row.tier as TenantTier,
    databaseBinding: row.databaseBinding as TenantDatabaseBinding,
  };
}

async function recomputeImportTotals(
  execute: Parameters<Parameters<typeof forTenant>[2]>[0],
  orgId: string,
  importId: string,
  options?: { fromDlq?: boolean },
): Promise<void> {
  // Lock parent import row first so concurrent consumer batches serialize finalization
  // inside their forTenant() transaction before reading import_row_results counts.
  const importRows = await execute(
    `SELECT total_rows, status
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [orgId, importId],
  );
  const totalRows = Number(importRows[0]?.total_rows ?? 0);
  const currentStatus = String(importRows[0]?.status ?? "processing");
  if (currentStatus === "refused" || currentStatus === "failed") {
    return;
  }

  const countsRows = await execute(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'done')::int AS done_count,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const doneCount = Number(countsRows[0]?.done_count ?? 0);
  const failedCount = Number(countsRows[0]?.failed_count ?? 0);

  let nextStatus = "processing";
  let isFinished = false;
  if (doneCount + failedCount >= totalRows) {
    isFinished = true;
    if (failedCount === 0) {
      nextStatus = "completed";
    } else if (options?.fromDlq && doneCount === 0) {
      nextStatus = "failed";
    } else {
      nextStatus = "completed_with_errors";
    }
  }

  await execute(
    `UPDATE public.imports
     SET processed_rows = $3,
         failed_rows = $4,
         status = $5,
         updated_at = now(),
         completed_at = CASE WHEN $6 THEN COALESCE(completed_at, now()) ELSE completed_at END
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, doneCount, failedCount, nextStatus, isFinished],
  );
}

export interface QueueConsumerOptions {
  clientFactory?: TenantClientFactory;
}

export async function handleOrderImportsBatch(
  batch: MessageBatch<unknown>,
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  options?: QueueConsumerOptions,
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = OrderImportBatchMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      emitStructuredLog("error", "queue.imports.invalid_message", {
        env,
        attrs: { issueCount: parsed.error.issues.length },
      });
      message.ack();
      continue;
    }

    const msg = parsed.data;
    const tenant = await resolveVerifiedTenantContext(env, {
      extra: { sub: msg.tenant.userId, orgId: msg.tenant.orgId },
    });

    if (!tenant || tenant.role !== "admin") {
      const reason = !tenant
        ? "Import stopped: user membership was revoked or organization is inactive."
        : `Import stopped: user role '${tenant.role}' is not authorized to import orders (admin role required).`;
      try {
        const routing = await resolveOrgRoutingForSystemUpdate(env, msg.tenant.orgId);
        if (routing) {
          await forTenant(
            env,
            routing,
            async (execute) => {
              await execute(
                `UPDATE public.imports
                 SET status = 'refused',
                     refusal_reason = $3,
                     updated_at = now(),
                     completed_at = COALESCE(completed_at, now())
                 WHERE org_id = $1 AND import_id = $2 AND status <> 'refused'`,
                [msg.tenant.orgId, msg.importId, reason],
              );
            },
            options?.clientFactory,
          );
        }
        message.ack();
      } catch (error) {
        emitStructuredLog("error", "queue.imports.refusal_record_failed", {
          env,
          trace: { orgId: msg.tenant.orgId, userId: msg.tenant.userId },
          error,
          attrs: { importId: msg.importId },
        });
        message.retry();
      }
      continue;
    }

    try {
      const outcome = await forTenant(
        env,
        tenant,
        async (execute): Promise<"ack" | "retry"> => {
          const existingImport = await execute(
            `SELECT import_id, status
             FROM public.imports
             WHERE org_id = $1 AND import_id = $2
             FOR UPDATE`,
            [tenant.orgId, msg.importId],
          );
          const importRow = existingImport[0];
          const status = typeof importRow?.status === "string" ? importRow.status : null;
          if (!importRow || status === "refused" || status === "failed") {
            return "ack";
          }
          if (status === "enqueueing") {
            return "retry";
          }
          if (
            status !== "queued" &&
            status !== "processing" &&
            status !== "completed" &&
            status !== "completed_with_errors"
          ) {
            return "ack";
          }

          for (const row of msg.rows) {
            const existingResult = await execute(
              `SELECT status
               FROM public.import_row_results
               WHERE org_id = $1 AND import_id = $2 AND row_number = $3
               LIMIT 1`,
              [tenant.orgId, msg.importId, row.rowNumber],
            );
            if (existingResult.length > 0) {
              continue;
            }

            try {
              const valid = validateParsedRow(row);
              const idempotencyKey = `import:${msg.importId}:row:${row.rowNumber}`;
              const created = await runCreateOrder(
                execute,
                tenant.orgId,
                {
                  customerId: valid.customerId,
                  orderDate: valid.orderDate,
                  items: [{ productId: valid.productId, quantity: valid.quantity }],
                },
                idempotencyKey,
              );
              await execute(
                `INSERT INTO public.import_row_results (import_id, org_id, row_number, status, order_id)
                 VALUES ($1, $2, $3, 'done', $4)
                 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                [msg.importId, tenant.orgId, row.rowNumber, created.orderId],
              );
            } catch (rowError) {
              if (rowError instanceof SalesInputError) {
                await execute(
                  `INSERT INTO public.import_row_results (import_id, org_id, row_number, status, error_reason)
                   VALUES ($1, $2, $3, 'failed', $4)
                   ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                  [msg.importId, tenant.orgId, row.rowNumber, rowError.message],
                );
                continue;
              }
              throw rowError;
            }
          }

          await recomputeImportTotals(execute, tenant.orgId, msg.importId);
          return "ack";
        },
        options?.clientFactory,
      );
      if (outcome === "retry") {
        message.retry();
      } else {
        message.ack();
      }
    } catch (error) {
      emitStructuredLog("error", "queue.imports.retry", {
        env,
        trace: { orgId: msg.tenant.orgId, userId: msg.tenant.userId },
        error,
        attrs: { importId: msg.importId },
      });
      message.retry();
    }
  }
}

export async function handleOrderImportsDlqBatch(
  batch: MessageBatch<unknown>,
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  options?: QueueConsumerOptions,
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = OrderImportBatchMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      message.ack();
      continue;
    }

    const msg = parsed.data;
    try {
      const routing = await resolveOrgRoutingForSystemUpdate(env, msg.tenant.orgId);
      if (!routing) {
        message.ack();
        continue;
      }

      await forTenant(
        env,
        routing,
        async (execute) => {
          const existingImport = await execute(
            `SELECT import_id, status
             FROM public.imports
             WHERE org_id = $1 AND import_id = $2
             FOR UPDATE`,
            [routing.orgId, msg.importId],
          );
          const importRow = existingImport[0];
          if (!importRow || importRow.status === "refused" || importRow.status === "failed") {
            return;
          }

          for (const row of msg.rows) {
            await execute(
              `INSERT INTO public.import_row_results (import_id, org_id, row_number, status, error_reason)
               VALUES ($1, $2, $3, 'failed', $4)
               ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
              [
                msg.importId,
                routing.orgId,
                row.rowNumber,
                "Exhausted queue retries and moved to dead-letter queue.",
              ],
            );
          }

          await recomputeImportTotals(execute, routing.orgId, msg.importId, { fromDlq: true });
        },
        options?.clientFactory,
      );
      message.ack();
    } catch (error) {
      emitStructuredLog("error", "queue.imports.dlq_retry", {
        env,
        trace: { orgId: msg.tenant.orgId },
        error,
        attrs: { importId: msg.importId },
      });
      message.retry();
    }
  }
}

export async function getImportStatus(
  env: Cloudflare.Env & Partial<HyperdriveEnv>,
  tenant: TenantContext,
  importId: string,
  options?: { clientFactory?: TenantClientFactory },
): Promise<ImportStatusResult> {
  return forTenant(
    env,
    tenant,
    async (execute) => {
      const importRows = await execute(
        `SELECT import_id, org_id, status, total_rows, processed_rows, failed_rows, refusal_reason, completed_at
         FROM public.imports
         WHERE org_id = $1 AND import_id = $2 AND user_id = $3
         LIMIT 1`,
        [tenant.orgId, importId, tenant.userId],
      );
      const job = importRows[0];
      if (!job) {
        throw new ImportNotFoundError("Import not found.");
      }

      const totalRows = Number(job.total_rows ?? 0);
      const processedRows = Number(job.processed_rows ?? 0);
      const failedRows = Number(job.failed_rows ?? 0);
      const status = String(job.status);
      const finished =
        status === "completed" ||
        status === "completed_with_errors" ||
        status === "failed" ||
        status === "refused" ||
        job.completed_at !== null;
      const pendingRows = finished ? 0 : Math.max(0, totalRows - processedRows - failedRows);

      const failureRows = await execute(
        `SELECT row_number, error_reason
         FROM public.import_row_results
         WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
         ORDER BY row_number ASC
         LIMIT $3`,
        [tenant.orgId, importId, MAX_FAILURE_DETAILS],
      );

      const failures: ImportFailureDetail[] = failureRows.map((row) => ({
        rowNumber: Number(row.row_number),
        reason: String(row.error_reason ?? "Row import failed."),
      }));

      return {
        importId: String(job.import_id),
        orgId: String(job.org_id),
        status,
        totalRows,
        processedRows,
        failedRows,
        pendingRows,
        finished,
        refusalReason: typeof job.refusal_reason === "string" ? job.refusal_reason : null,
        failures,
        truncatedFailureCount: Math.max(0, failedRows - failures.length),
      };
    },
    options?.clientFactory,
  );
}
