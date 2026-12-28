import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "pg";
import {
  BusinessQuestionSchema,
  CompareQuestionSchema,
  BUSINESS_QUESTION_SQL,
  runBusinessQuestion,
  runCompareDesigns,
  runDescribeSchema,
} from "../src/sales-queries.ts";

let client;

before(async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL must be set (via --env-file=.dev.vars) to run DB tests.");
  client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Neon DB test client error:", err.message);
  });
  await client.connect();
});

after(async () => {
  await client?.end();
});

const execute = async (sql, params = []) => {
  const result = await client.query(sql, params);
  return result.rows;
};

test("describe_schema returns all 5 normalized tables and constraints from Neon dev", async () => {
  const schema = await runDescribeSchema(execute);
  const tableNames = [...new Set(schema.columns.map((c) => c.table_name))].sort();
  assert.deepEqual(tableNames, [
    "categories",
    "customers",
    "order_items",
    "orders",
    "products",
  ]);
  assert.ok(schema.constraints.some((c) => c.constraint_type === "FOREIGN KEY"));
  assert.ok(schema.constraints.some((c) => c.constraint_type === "CHECK"));
});

test("all 10 answer_business_question SQL queries execute cleanly against Neon dev", async () => {
  for (const question of BusinessQuestionSchema.options) {
    assert.ok(BUSINESS_QUESTION_SQL[question].includes("$1"), `${question} must parameterize org_id`);
    const result = await runBusinessQuestion(execute, "demo-org", question);
    assert.equal(result.orgId, "demo-org");
    assert.ok(result.rowCount > 0, `${question} should return rows for demo-org`);
  }

  const aov = await runBusinessQuestion(execute, "demo-org", "average_order_value");
  assert.equal(aov.rows[0].total_revenue, "6135.00");
});

test("all 3 compare_designs checks execute cleanly against Neon dev", async () => {
  for (const question of CompareQuestionSchema.options) {
    const res = await runCompareDesigns(execute, "demo-org", question);
    assert.equal(res.orgId, "demo-org");
  }

  const cities = await runCompareDesigns(execute, "demo-org", "customer_cities");
  assert.equal(cities.flatDesignAnomalies.length, 1);
  assert.equal(cities.normalizedResult.length, 6);

  const multi = await runCompareDesigns(execute, "demo-org", "multi_product_cells");
  assert.equal(multi.flatMultiProductRows.length, 2);
  assert.equal(multi.normalizedAtomicLineCount, 22);
});

test("cross-tenant isolation in Neon Postgres keeps org A and org B strictly separate", async () => {
  await client.query("BEGIN");
  try {
    await client.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ('test-org-b', 'cust-b1', 'Org B Customer', 'b@example.test', 'Peshawar')",
    );
    await client.query(
      "INSERT INTO public.categories (org_id, category_id, name) VALUES ('test-org-b', 'cat-b1', 'Org B Category')",
    );
    await client.query(
      "INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price) VALUES ('test-org-b', 'prod-b1', 'cat-b1', 'Org B Item', 999.00)",
    );
    await client.query(
      "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ('test-org-b', 'ORD-B-1', 'cust-b1', '2026-12-15')",
    );
    await client.query(
      "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('test-org-b', 'ORD-B-1', 1, 'prod-b1', 1, 999.00)",
    );

    const aovA = await runBusinessQuestion(execute, "demo-org", "average_order_value");
    const aovB = await runBusinessQuestion(execute, "test-org-b", "average_order_value");
    const aovEmpty = await runBusinessQuestion(execute, "unknown-org", "average_order_value");

    assert.equal(aovA.rows[0].total_revenue, "6135.00");
    assert.equal(aovB.rows[0].total_revenue, "999.00");
    assert.equal(aovEmpty.rows[0].total_revenue, "0.00");
  } finally {
    await client.query("ROLLBACK");
  }
});
