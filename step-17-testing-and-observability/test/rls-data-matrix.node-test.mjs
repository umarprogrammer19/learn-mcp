import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import pg from "pg";
import {
  BUSINESS_QUESTION_SQL,
  runCreateOrder,
  runGetSalesSummary,
  runListOrders,
} from "../src/sales-queries.ts";

const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
];

const hasDevEnv = Boolean(process.env.DATABASE_URL && process.env.CONNECTOR_DATABASE_URL);

function sqlHasOrgIdFilter(sql) {
  return /\borg_id\s*=\s*\$\d+/i.test(sql);
}

test("static query inspection enforces org_id filter on every business query and catches a planted missing-org_id query", () => {
  for (const [key, sql] of Object.entries(BUSINESS_QUESTION_SQL)) {
    assert.equal(sqlHasOrgIdFilter(sql), true, `${key} SQL must filter by org_id = $1`);
  }

  const source = readFileSync(resolve(import.meta.dirname, "../src/sales-queries.ts"), "utf8");
  for (const fnName of ["runListOrders", "runGetSalesSummary", "runCreateOrder"]) {
    const start = source.indexOf(`export async function ${fnName}`);
    assert.ok(start !== -1, `Expected ${fnName} in src/sales-queries.ts`);
    const body = source.slice(start, start + 3000);
    assert.match(body, /org_id\s*=\s*\$1/, `${fnName} must anchor queries with org_id = $1`);
  }

  // Planted Bug 3: a query missing org_id in its WHERE clause.
  const plantedBugSql = "SELECT order_id, customer_id FROM public.orders ORDER BY order_date DESC";
  assert.equal(sqlHasOrgIdFilter(plantedBugSql), false, "Query inspection must catch missing org_id filter");
});

test(
  "RLS is enabled and forced on all 5 business tables and lesson 19.10 gaps are closed",
  { skip: !hasDevEnv && "DATABASE_URL and CONNECTOR_DATABASE_URL not set" },
  async () => {
    const owner = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20000 });
    await owner.connect();
    try {
      const rls = await owner.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE relnamespace = 'public'::regnamespace
           AND relname = ANY($1::text[])
         ORDER BY relname`,
        [BUSINESS_TABLES],
      );
      assert.equal(rls.rows.length, 5);
      for (const row of rls.rows) {
        assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS enabled`);
        assert.equal(row.relforcerowsecurity, true, `${row.relname} must have FORCE ROW LEVEL SECURITY`);
      }

      const policies = await owner.query(
        `SELECT tablename, policyname, cmd, qual, with_check
         FROM pg_policies
         WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
        [BUSINESS_TABLES],
      );
      assert.equal(policies.rows.length, 5);
      for (const p of policies.rows) {
        assert.match(p.qual, /current_setting\('app\.tenant_id'::text,\s*true\)/);
        assert.match(p.with_check, /current_setting\('app\.tenant_id'::text,\s*true\)/);
      }

      // Lesson 19.10 gap checks: no TRUNCATE for connector or owner, no SECURITY DEFINER, no unsafe views/matviews
      for (const tbl of BUSINESS_TABLES) {
        const priv = await owner.query(
          `SELECT has_table_privilege('mcp_connector', $1, 'TRUNCATE') AS conn_t,
                  has_table_privilege(current_user, $1, 'TRUNCATE') AS owner_t`,
          [`public.${tbl}`],
        );
        assert.equal(priv.rows[0].conn_t, false, `mcp_connector must not have TRUNCATE on ${tbl}`);
        assert.equal(priv.rows[0].owner_t, false, `owner must not have TRUNCATE on ${tbl}`);
      }

      const secDef = await owner.query(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging') AND p.prosecdef = true`,
      );
      assert.equal(secDef.rows.length, 0, "No SECURITY DEFINER functions should exist in public/staging");

      const unsafeViews = await owner.query(
        `SELECT c.relname, c.relkind
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('v', 'm')
           AND NOT ('security_invoker=true' = ANY(COALESCE(c.reloptions, ARRAY[]::text[])))`,
      );
      assert.equal(unsafeViews.rows.length, 0, "No views without security_invoker=true or matviews may exist");
    } finally {
      await owner.end();
    }
  },
);

test(
  "Data Matrix proves SELECT/INSERT/UPDATE/DELETE isolation, missing-tenant fail-closed, and catches planted bugs 1 & 2 (but not bug 3)",
  { skip: !hasDevEnv && "DATABASE_URL and CONNECTOR_DATABASE_URL not set" },
  async () => {
    const connector = new pg.Client({
      connectionString: process.env.CONNECTOR_DATABASE_URL,
      connectionTimeoutMillis: 20000,
    });
    const owner = new pg.Client({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 20000,
    });
    await connector.connect();
    await owner.connect();

    const orgA = "demo-org";
    const orgB = `matrix-org-b-${crypto.randomUUID().slice(0, 8)}`;

    try {
      // Seed isolated orgB fixture using owner (committed briefly only for cross-connection matrix, cleaned in finally)
      await owner.query("BEGIN");
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgB]);
      await owner.query(
        "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust-b', 'OrgB Customer', $2, 'Islamabad')",
        [orgB, `${orgB}@example.invalid`],
      );
      await owner.query(
        "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'cat-b', $2)",
        [orgB, `Cat-${orgB}`],
      );
      await owner.query(
        "INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price) VALUES ($1, 'prod-b', 'cat-b', $2, 99.00)",
        [orgB, `Prod-${orgB}`],
      );
      await owner.query(
        "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'ORD-B-1', 'cust-b', '2026-05-01')",
        [orgB],
      );
      await owner.query(
        "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ORD-B-1', 1, 'prod-b', 2, 99.00)",
        [orgB],
      );
      await owner.query("COMMIT");

      // 1. Missing tenant context fails closed on all 5 tables
      await connector.query("BEGIN");
      for (const tbl of BUSINESS_TABLES) {
        const sel = await connector.query(`SELECT COUNT(*)::int AS cnt FROM public.${tbl}`);
        assert.equal(sel.rows[0].cnt, 0, `Missing tenant context must see 0 rows in ${tbl}`);
      }
      await assert.rejects(
        connector.query(
          "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'x', 'x')",
          [orgA],
        ),
        { code: "42501" },
      );
      await connector.query("ROLLBACK");

      // 2. Acting as orgA: SELECT, INSERT, UPDATE, DELETE cannot touch orgB on any table
      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);

      for (const tbl of BUSINESS_TABLES) {
        const crossSel = await connector.query(
          `SELECT COUNT(*)::int AS cnt FROM public.${tbl} WHERE org_id = $1`,
          [orgB],
        );
        assert.equal(crossSel.rows[0].cnt, 0, `orgA must see 0 orgB rows in ${tbl}`);
      }

      // Cross-tenant INSERT must fail with 42501
      await assert.rejects(
        connector.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'c-bad', 'Bad', 'bad@example.invalid', 'Lahore')",
          [orgB],
        ),
        { code: "42501" },
      );
      await connector.query("ROLLBACK");

      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      await assert.rejects(
        connector.query(
          "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'cat-bad', 'BadCat')",
          [orgB],
        ),
        { code: "42501" },
      );
      await connector.query("ROLLBACK");

      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      // Cross-tenant UPDATE/DELETE must affect 0 rows
      const upd = await connector.query(
        "UPDATE public.customers SET city = 'Hacked' WHERE org_id = $1",
        [orgB],
      );
      assert.equal(upd.rowCount, 0);
      const del = await connector.query(
        "DELETE FROM public.orders WHERE org_id = $1",
        [orgB],
      );
      assert.equal(del.rowCount, 0);

      // Cross-tenant UPDATE attempting to rewrite org_id to orgB must fail with 42501
      await assert.rejects(
        connector.query(
          "UPDATE public.categories SET org_id = $1 WHERE org_id = $2",
          [orgB, orgA],
        ),
        { code: "42501" },
      );
      await connector.query("ROLLBACK");

      // 3. Tool-level cross-tenant checks under forTenant-equivalent transaction
      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      const exec = async (sql, params = []) => (await connector.query(sql, params)).rows;
      await assert.rejects(
        runCreateOrder(exec, orgA, {
          customerId: "cust-b",
          items: [{ productId: "prod-b", quantity: 1 }],
        }),
        /Customer not found\./,
      );
      const listA = await runListOrders(exec, orgA, { limit: 50 });
      assert.equal(listA.orders.some((o) => o.order_id === "ORD-B-1"), false);
      const sumA = await runGetSalesSummary(exec, orgA, { groupBy: "customer", limit: 25 });
      assert.equal(sumA.groups.some((g) => g.customer_id === "cust-b"), false);

      // Planted Bug 3: query missing org_id in WHERE clause inside forTenant('orgA')
      // Data Matrix CANNOT catch this because Forced RLS still hides orgB's rows.
      const bug3Rows = await exec("SELECT order_id, org_id FROM public.orders");
      assert.equal(bug3Rows.every((r) => r.org_id === orgA), true);
      assert.equal(bug3Rows.some((r) => r.org_id === orgB), false);
      await connector.query("ROLLBACK");

      // Planted Bug 2: query outside forTenant (no set_config) -> caught because 0 orgA rows returned
      await connector.query("BEGIN");
      const bug2Rows = await connector.query("SELECT order_id FROM public.orders WHERE org_id = $1", [orgA]);
      assert.equal(bug2Rows.rows.length, 0, "Data matrix catches query outside forTenant (sees 0 rows)");
      await connector.query("ROLLBACK");

      // Planted Bug 1: weakened WITH CHECK (true) policy inside a rolled-back owner transaction -> caught by INSERT check
      await owner.query("BEGIN");
      await owner.query("DROP POLICY IF EXISTS planted_weak_insert ON public.categories");
      await owner.query("CREATE POLICY planted_weak_insert ON public.categories FOR INSERT TO PUBLIC WITH CHECK (true)");
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      const leakedInsert = await owner.query(
        "INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'cat-leak', 'Leaked')",
        [orgB],
      );
      assert.equal(leakedInsert.rowCount, 1, "Planted WITH CHECK (true) bug allows cross-tenant insert, proving Data Matrix catches it");
      await owner.query("ROLLBACK");
    } finally {
      // Clean up orgB fixture atomically under orgB tenant context
      await owner.query("BEGIN").catch(() => {});
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgB]).catch(() => {});
      await owner.query("DELETE FROM public.order_items WHERE org_id = $1", [orgB]).catch(() => {});
      await owner.query("DELETE FROM public.orders WHERE org_id = $1", [orgB]).catch(() => {});
      await owner.query("DELETE FROM public.products WHERE org_id = $1", [orgB]).catch(() => {});
      await owner.query("DELETE FROM public.categories WHERE org_id = $1", [orgB]).catch(() => {});
      await owner.query("DELETE FROM public.customers WHERE org_id = $1", [orgB]).catch(() => {});
      await owner.query("COMMIT").catch(() => {});
      await connector.end().catch(() => {});
      await owner.end().catch(() => {});
    }
  },
);
