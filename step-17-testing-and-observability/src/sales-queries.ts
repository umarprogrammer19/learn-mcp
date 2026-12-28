import { z } from "zod";

export type QueryRow = Record<string, unknown>;
export type SqlQueryExecutor = (sql: string, params?: unknown[]) => Promise<QueryRow[]>;

export const BusinessQuestionSchema = z.enum([
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "order_count_by_month",
  "lowest_selling_products",
  "customer_order_summary",
]);

export type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

export const CompareQuestionSchema = z.enum([
  "customer_cities",
  "multi_product_cells",
  "revenue_and_line_counts",
]);

export type CompareQuestion = z.infer<typeof CompareQuestionSchema>;

export const BUSINESS_QUESTION_SQL: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity * oi.unit_price)::numeric(12, 2)::text AS revenue
    FROM public.orders o
    INNER JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
    GROUP BY 1
    ORDER BY 1 ASC`,
  top_products: `
    SELECT p.product_id,
           p.name AS product_name,
           c.name AS category_name,
           SUM(oi.quantity)::int AS units_sold,
           SUM(oi.quantity * oi.unit_price)::numeric(12, 2)::text AS revenue
    FROM public.order_items oi
    INNER JOIN public.products p
      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    INNER JOIN public.categories c
      ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE oi.org_id = $1
    GROUP BY p.product_id, p.name, c.name
    ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.name ASC
    LIMIT 10`,
  best_customers: `
    SELECT cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity * oi.unit_price)::numeric(12, 2)::text AS total_spent
    FROM public.customers cu
    INNER JOIN public.orders o
      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
    INNER JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE cu.org_id = $1
    GROUP BY cu.customer_id, cu.name, cu.city
    ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.name ASC
    LIMIT 10`,
  revenue_by_category: `
    SELECT c.category_id,
           c.name AS category_name,
           SUM(oi.quantity)::int AS units_sold,
           SUM(oi.quantity * oi.unit_price)::numeric(12, 2)::text AS revenue
    FROM public.categories c
    INNER JOIN public.products p
      ON p.org_id = c.org_id AND p.category_id = c.category_id
    INNER JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    WHERE c.org_id = $1
    GROUP BY c.category_id, c.name
    ORDER BY SUM(oi.quantity * oi.unit_price) DESC, c.name ASC`,
  revenue_by_city: `
    SELECT cu.city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity * oi.unit_price)::numeric(12, 2)::text AS revenue
    FROM public.customers cu
    INNER JOIN public.orders o
      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
    INNER JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE cu.org_id = $1
    GROUP BY cu.city
    ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.city ASC`,
  average_order_value: `
    WITH order_totals AS (
      SELECT o.order_id,
             SUM(oi.quantity * oi.unit_price) AS order_total
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id
    )
    SELECT COUNT(*)::int AS order_count,
           COALESCE(AVG(order_total), 0)::numeric(12, 2)::text AS average_order_value,
           COALESCE(SUM(order_total), 0)::numeric(12, 2)::text AS total_revenue
    FROM order_totals`,
  repeat_customers: `
    SELECT cu.customer_id,
           cu.name AS customer_name,
           cu.email,
           COUNT(DISTINCT o.order_id)::int AS order_count
    FROM public.customers cu
    INNER JOIN public.orders o
      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
    WHERE cu.org_id = $1
    GROUP BY cu.customer_id, cu.name, cu.email
    HAVING COUNT(DISTINCT o.order_id) > 1
    ORDER BY order_count DESC, cu.name ASC`,
  order_count_by_month: `
    SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
           COUNT(*)::int AS order_count
    FROM public.orders
    WHERE org_id = $1
    GROUP BY 1
    ORDER BY 1 ASC`,
  lowest_selling_products: `
    SELECT p.product_id,
           p.name AS product_name,
           COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
           COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS revenue
    FROM public.products p
    LEFT JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    WHERE p.org_id = $1
    GROUP BY p.product_id, p.name
    ORDER BY COALESCE(SUM(oi.quantity * oi.unit_price), 0) ASC, p.name ASC
    LIMIT 10`,
  customer_order_summary: `
    SELECT cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           MIN(o.order_date)::text AS first_order_date,
           MAX(o.order_date)::text AS last_order_date,
           COUNT(DISTINCT o.order_id)::int AS order_count
    FROM public.customers cu
    LEFT JOIN public.orders o
      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
    WHERE cu.org_id = $1
    GROUP BY cu.customer_id, cu.name, cu.city
    ORDER BY cu.name ASC`,
};

export async function runDescribeSchema(execute: SqlQueryExecutor) {
  const columns = await execute(
    `SELECT table_name,
            column_name,
            data_type,
            is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
     ORDER BY table_name ASC, ordinal_position ASC`,
  );

  const constraints = await execute(
    `SELECT tc.table_name,
            tc.constraint_name,
            tc.constraint_type
     FROM information_schema.table_constraints tc
     WHERE tc.table_schema = 'public'
       AND tc.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
       AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE', 'CHECK')
     ORDER BY tc.table_name ASC, tc.constraint_type ASC, tc.constraint_name ASC`,
  );

  return { columns, constraints };
}

export async function runBusinessQuestion(
  execute: SqlQueryExecutor,
  orgId: string,
  question: BusinessQuestion,
) {
  const sql = BUSINESS_QUESTION_SQL[question];
  const rows = await execute(sql, [orgId]);
  return { question, orgId, rowCount: rows.length, rows };
}

export async function runCompareDesigns(
  execute: SqlQueryExecutor,
  orgId: string,
  question: CompareQuestion,
) {
  if (question === "customer_cities") {
    const flatAnomalies = await execute(
      `SELECT customer_email,
              customer_name,
              COUNT(DISTINCT customer_city)::int AS distinct_cities,
              array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
       FROM staging.flat_sales
       GROUP BY customer_email, customer_name
       HAVING COUNT(DISTINCT customer_city) > 1`,
    );
    const normalizedCustomers = await execute(
      `SELECT email, name, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY email ASC`,
      [orgId],
    );
    return {
      question,
      orgId,
      flatDesignAnomalies: flatAnomalies,
      normalizedResult: normalizedCustomers,
      explanation:
        "staging.flat_sales repeats customer_city on every order row, leaving conflicting cities; public.customers stores one canonical city per customer.",
    };
  }

  if (question === "multi_product_cells") {
    const flatMultiProduct = await execute(
      `SELECT row_id, order_ref, product_name, category_name
       FROM staging.flat_sales
       WHERE product_name LIKE '%,%'
       ORDER BY row_id ASC`,
    );
    const normalizedLines = await execute(
      `SELECT COUNT(*)::int AS atomic_line_count
       FROM public.order_items
       WHERE org_id = $1`,
      [orgId],
    );
    return {
      question,
      orgId,
      flatMultiProductRows: flatMultiProduct,
      normalizedAtomicLineCount: normalizedLines[0]?.atomic_line_count ?? 0,
      explanation:
        "staging.flat_sales packs multiple products into single cells (violating 1NF); public.order_items stores one atomic product per row.",
    };
  }

  const flatTotals = await execute(
    `SELECT COUNT(*)::int AS row_count,
            COALESCE(SUM(line_total), 0)::numeric(12, 2)::text AS total_revenue
     FROM staging.flat_sales`,
  );
  const normalizedTotals = await execute(
    `SELECT COUNT(*)::int AS line_count,
            COALESCE(SUM(quantity * unit_price), 0)::numeric(12, 2)::text AS total_revenue
     FROM public.order_items
     WHERE org_id = $1`,
    [orgId],
  );
  return {
    question,
    orgId,
    flatSummary: flatTotals[0] ?? { row_count: 0, total_revenue: "0.00" },
    normalizedSummary: normalizedTotals[0] ?? { line_count: 0, total_revenue: "0.00" },
    explanation:
      "Total revenue matches between staging and normalized 3NF tables for seeded demo data while eliminating update, insert, and delete anomalies.",
  };
}

// ============================================================
// Step 06: Paginated list_orders & aggregated get_sales_summary
// ============================================================

export class SalesInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SalesInputError";
  }
}

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.")
  .refine((val) => {
    const [y, m, d] = val.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, "Date must be a valid calendar date.");

export const ListOrdersInputSchema = z.object({
  dateFrom: IsoDateSchema.optional().describe("Inclusive start order date (YYYY-MM-DD)."),
  dateTo: IsoDateSchema.optional().describe("Inclusive end order date (YYYY-MM-DD)."),
  customer: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Filter by customer ID, email, or name (case-insensitive match)."),
  product: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Filter by product ID or name (case-insensitive match)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Maximum orders per page (1-50, default 10)."),
  cursor: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Opaque nextCursor value returned by a previous list_orders call."),
});

export type ListOrdersInput = z.infer<typeof ListOrdersInputSchema>;

export const SummaryGroupBySchema = z.enum(["month", "product", "customer"]);
export type SummaryGroupBy = z.infer<typeof SummaryGroupBySchema>;

export const GetSalesSummaryInputSchema = z.object({
  groupBy: SummaryGroupBySchema.describe("Aggregate sales totals by month, product, or customer."),
  dateFrom: IsoDateSchema.optional().describe("Inclusive start order date (YYYY-MM-DD)."),
  dateTo: IsoDateSchema.optional().describe("Inclusive end order date (YYYY-MM-DD)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(10)
    .describe("Maximum summary groups to return (1-25, default 10)."),
}).strict();

export type GetSalesSummaryInput = z.infer<typeof GetSalesSummaryInputSchema>;

function assertDateRange(dateFrom?: string, dateTo?: string) {
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new SalesInputError("dateFrom must be on or before dateTo.");
  }
}

export function encodeOrderCursor(orderDate: string, orderId: string): string {
  const payload = JSON.stringify({ d: orderDate, id: orderId });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeOrderCursor(cursor: string): { orderDate: string; orderId: string } {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as { d?: unknown; id?: unknown };
    if (
      typeof parsed?.d !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parsed.d) ||
      typeof parsed?.id !== "string" ||
      parsed.id.length === 0 ||
      parsed.id.length > 128
    ) {
      throw new Error("Invalid cursor shape");
    }
    return { orderDate: parsed.d, orderId: parsed.id };
  } catch {
    throw new SalesInputError(
      "Invalid pagination cursor. Omit cursor or pass nextCursor from a previous list_orders response.",
    );
  }
}

export async function runListOrders(
  execute: SqlQueryExecutor,
  orgId: string,
  input: ListOrdersInput,
) {
  assertDateRange(input.dateFrom, input.dateTo);
  const decodedCursor = input.cursor ? decodeOrderCursor(input.cursor) : null;

  const params: unknown[] = [orgId];
  const conditions: string[] = ["o.org_id = $1"];

  if (input.dateFrom) {
    params.push(input.dateFrom);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (input.dateTo) {
    params.push(input.dateTo);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }
  if (input.customer) {
    params.push(input.customer);
    const exactIdx = params.length;
    params.push(`%${input.customer}%`);
    const likeIdx = params.length;
    conditions.push(
      `(cu.customer_id = $${exactIdx} OR cu.name ILIKE $${likeIdx} OR cu.email ILIKE $${likeIdx})`,
    );
  }
  if (input.product) {
    params.push(input.product);
    const exactIdx = params.length;
    params.push(`%${input.product}%`);
    const likeIdx = params.length;
    conditions.push(
      `EXISTS (
        SELECT 1
        FROM public.order_items p_oi
        INNER JOIN public.products p
          ON p.org_id = p_oi.org_id AND p.product_id = p_oi.product_id
        WHERE p_oi.org_id = o.org_id
          AND p_oi.order_id = o.order_id
          AND (p.product_id = $${exactIdx} OR p.name ILIKE $${likeIdx})
      )`,
    );
  }
  if (decodedCursor) {
    params.push(decodedCursor.orderDate, decodedCursor.orderId);
    const dateIdx = params.length - 1;
    const idIdx = params.length;
    conditions.push(
      `(o.order_date < $${dateIdx}::date OR (o.order_date = $${dateIdx}::date AND o.order_id < $${idIdx}))`,
    );
  }

  params.push(input.limit + 1);
  const limitIdx = params.length;

  const rows = await execute(
    `SELECT o.order_id,
            to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
            cu.customer_id,
            cu.name AS customer_name,
            cu.city AS customer_city,
            COUNT(oi.line_no)::int AS line_count,
            COALESCE(SUM(oi.quantity), 0)::int AS total_units,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS total_amount
     FROM public.orders o
     INNER JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY o.order_id, o.order_date, cu.customer_id, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $${limitIdx}`,
    params,
  );

  const hasMore = rows.length > input.limit;
  const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
  const lastRow = pageRows.at(-1);
  const nextCursor =
    hasMore &&
    lastRow &&
    typeof lastRow.order_date === "string" &&
    typeof lastRow.order_id === "string"
      ? encodeOrderCursor(lastRow.order_date, lastRow.order_id)
      : null;

  return {
    orgId,
    orders: pageRows,
    pageSize: pageRows.length,
    hasMore,
    nextCursor,
  };
}

export async function runGetSalesSummary(
  execute: SqlQueryExecutor,
  orgId: string,
  input: GetSalesSummaryInput,
) {
  assertDateRange(input.dateFrom, input.dateTo);

  const params: unknown[] = [orgId];
  const conditions: string[] = ["o.org_id = $1"];
  if (input.dateFrom) {
    params.push(input.dateFrom);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (input.dateTo) {
    params.push(input.dateTo);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }
  const whereClause = conditions.join(" AND ");

  const totalsRows = await execute(
    `SELECT COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS total_revenue
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClause}`,
    params,
  );

  const groupParams = [...params, input.limit];
  const limitIdx = groupParams.length;

  let groupSql: string;
  if (input.groupBy === "month") {
    groupSql = `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS period,
             COUNT(DISTINCT o.order_id)::int AS order_count,
             COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
             COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereClause}
      GROUP BY 1
      ORDER BY 1 ASC
      LIMIT $${limitIdx}`;
  } else if (input.groupBy === "product") {
    groupSql = `
      SELECT p.product_id,
             p.name AS product_name,
             c.name AS category_name,
             COUNT(DISTINCT o.order_id)::int AS order_count,
             COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
             COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      INNER JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      INNER JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${whereClause}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.name ASC
      LIMIT $${limitIdx}`;
  } else {
    groupSql = `
      SELECT cu.customer_id,
             cu.name AS customer_name,
             cu.city,
             COUNT(DISTINCT o.order_id)::int AS order_count,
             COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
             COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12, 2)::text AS revenue
      FROM public.orders o
      INNER JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereClause}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.name ASC
      LIMIT $${limitIdx}`;
  }

  const groups = await execute(groupSql, groupParams);
  const rawTotals = totalsRows[0] ?? {};

  return {
    orgId,
    groupBy: input.groupBy,
    dateFrom: input.dateFrom ?? null,
    dateTo: input.dateTo ?? null,
    totals: {
      orderCount: Number(rawTotals.order_count ?? 0),
      unitsSold: Number(rawTotals.units_sold ?? 0),
      totalRevenue: String(rawTotals.total_revenue ?? "0.00"),
    },
    groupCount: groups.length,
    groups,
  };
}

export const CreateOrderItemSchema = z
  .object({
    productId: z.string().trim().min(1).max(64).describe("Product ID to order."),
    quantity: z.number().int().min(1).max(10000).describe("Positive integer quantity."),
  })
  .strict();

export const CreateOrderInputSchema = z
  .object({
    customerId: z.string().trim().min(1).max(64).describe("Customer ID placing the order."),
    orderDate: IsoDateSchema.optional().describe("Optional order date (YYYY-MM-DD); defaults to today (UTC)."),
    items: z
      .array(CreateOrderItemSchema)
      .min(1, "At least one order item is required.")
      .max(50, "Cannot exceed 50 items per order.")
      .describe("Order line items with productId and positive integer quantity."),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof CreateOrderInputSchema>;

export async function runCreateOrder(
  execute: SqlQueryExecutor,
  orgId: string,
  input: CreateOrderInput,
  idempotencyKey?: string,
  options?: {
    onOrderCreated?: (
      txExecute: SqlQueryExecutor,
      order: {
        orderId: string;
        customerId: string;
        customerName: string;
        orderDate: string;
        lineCount: number;
        totalUnits: number;
        totalAmount: string;
      },
    ) => Promise<void>;
  },
) {
  if (idempotencyKey) {
    const existingOrders = await execute(
      `SELECT order_id, customer_id, order_date::text AS order_date
       FROM public.orders
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [orgId, idempotencyKey],
    );
    const existing = existingOrders[0];
    if (existing && typeof existing.order_id === "string") {
      const existingItems = await execute(
        `SELECT oi.line_no,
                oi.product_id,
                p.name AS product_name,
                oi.quantity,
                oi.unit_price::numeric(10, 2)::text AS unit_price
         FROM public.order_items oi
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.order_id = $2
         ORDER BY oi.line_no ASC`,
        [orgId, existing.order_id],
      );
      let totalUnits = 0;
      let totalCents = 0;
      const items = existingItems.map((row) => {
        const quantity = Number(row.quantity);
        const unitPrice = String(row.unit_price);
        const lineCents = Math.round(Number(unitPrice) * 100) * quantity;
        totalUnits += quantity;
        totalCents += lineCents;
        return {
          lineNo: Number(row.line_no),
          productId: String(row.product_id),
          productName: String(row.product_name ?? row.product_id),
          quantity,
          unitPrice,
          lineTotal: (lineCents / 100).toFixed(2),
        };
      });
      return {
        orgId,
        orderId: existing.order_id,
        customerId: String(existing.customer_id),
        orderDate: String(existing.order_date).slice(0, 10),
        lineCount: items.length,
        totalUnits,
        totalAmount: (totalCents / 100).toFixed(2),
        items,
        idempotentReplay: true,
      };
    }
  }

  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      throw new SalesInputError("Duplicate productId in items; combine quantities into one line.");
    }
    seenProducts.add(item.productId);
  }

  const customers = await execute(
    `SELECT customer_id, name
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [orgId, input.customerId],
  );
  if (customers.length === 0) {
    throw new SalesInputError("Customer not found.");
  }

  const productIds = input.items.map((item) => item.productId);
  const products = await execute(
    `SELECT product_id, name, catalog_price::numeric(10, 2)::text AS catalog_price
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [orgId, productIds],
  );

  const productById = new Map<string, { name: string; catalogPrice: string }>();
  for (const row of products) {
    if (typeof row.product_id === "string" && typeof row.catalog_price === "string") {
      productById.set(row.product_id, {
        name: typeof row.name === "string" ? row.name : row.product_id,
        catalogPrice: row.catalog_price,
      });
    }
  }

  for (const item of input.items) {
    if (!productById.has(item.productId)) {
      throw new SalesInputError("One or more products were not found.");
    }
  }

  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const orderId = `ORD-${orderDate.replace(/-/g, "")}-${crypto.randomUUID().slice(0, 8)}`;

  await execute(
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, idempotency_key)
     VALUES ($1, $2, $3, $4::date, $5)`,
    [orgId, orderId, input.customerId, orderDate, idempotencyKey ?? null],
  );

  const insertedItems: Array<{
    lineNo: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: string;
    lineTotal: string;
  }> = [];

  let totalUnits = 0;
  let totalCents = 0;

  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i];
    const lineNo = i + 1;
    const product = productById.get(item.productId)!;

    await execute(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6::numeric(10, 2))`,
      [orgId, orderId, lineNo, item.productId, item.quantity, product.catalogPrice],
    );

    const unitCents = Math.round(Number(product.catalogPrice) * 100);
    const lineCents = unitCents * item.quantity;
    totalUnits += item.quantity;
    totalCents += lineCents;

    insertedItems.push({
      lineNo,
      productId: item.productId,
      productName: product.name,
      quantity: item.quantity,
      unitPrice: product.catalogPrice,
      lineTotal: (lineCents / 100).toFixed(2),
    });
  }

  const totalAmount = (totalCents / 100).toFixed(2);
  const customerName = String(customers[0]?.name ?? input.customerId);

  if (options?.onOrderCreated) {
    await options.onOrderCreated(execute, {
      orderId,
      customerId: input.customerId,
      customerName,
      orderDate,
      lineCount: insertedItems.length,
      totalUnits,
      totalAmount,
    });
  }

  return {
    orgId,
    orderId,
    customerId: input.customerId,
    orderDate,
    lineCount: insertedItems.length,
    totalUnits,
    totalAmount,
    items: insertedItems,
  };
}

export async function runGetOrderFormCatalog(
  execute: SqlQueryExecutor,
  orgId: string,
) {
  const customers = await execute(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
     ORDER BY name ASC, customer_id ASC
     LIMIT 100`,
    [orgId],
  );
  const products = await execute(
    `SELECT product_id, name, catalog_price::numeric(10, 2)::text AS catalog_price
     FROM public.products
     WHERE org_id = $1
     ORDER BY name ASC, product_id ASC
     LIMIT 100`,
    [orgId],
  );

  return {
    orgId,
    customers,
    products,
  };
}
