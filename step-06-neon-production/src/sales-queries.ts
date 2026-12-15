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
