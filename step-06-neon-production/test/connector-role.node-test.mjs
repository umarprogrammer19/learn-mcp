import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import pg from "pg";

const MIGRATION_PATH = resolve(import.meta.dirname, "../db/migrations/005_connector_role.sql");
const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
];

test("005_connector_role.sql defines NOBYPASSRLS without hardcoded passwords or TRUNCATE", () => {
  const sql = readFileSync(MIGRATION_PATH, "utf8");
  assert.match(sql, /\bNOBYPASSRLS\b/);
  assert.match(sql, /\bNOSUPERUSER\b/);
  assert.match(sql, /\bNOCREATEDB\b/);
  assert.match(sql, /\bNOCREATEROLE\b/);
  assert.doesNotMatch(sql, /\bPASSWORD\s+'/i);
  assert.match(sql, /REVOKE\s+TRUNCATE\s+ON\s+TABLE/i);
  assert.match(sql, /REVOKE\s+CREATE\s+ON\s+SCHEMA\s+public\s+FROM\s+PUBLIC/i);
});

const hasDatabaseUrl = Boolean(process.env.DATABASE_URL);

test(
  "mcp_connector has rolbypassrls = false and least-privilege table grants on Neon",
  { skip: !hasDatabaseUrl && "DATABASE_URL not set; run with --env-file=.dev.vars or .env.step06" },
  async () => {
    const client = new pg.Client({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 20000,
    });
    await client.connect();
    try {
      const roleRes = await client.query(
        `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls
         FROM pg_roles
         WHERE rolname = 'mcp_connector'`,
      );
      assert.equal(roleRes.rows.length, 1, "mcp_connector role must exist");
      const role = roleRes.rows[0];
      assert.equal(role.rolbypassrls, false, "mcp_connector must have rolbypassrls = false");
      assert.equal(role.rolsuper, false);
      assert.equal(role.rolcreatedb, false);
      assert.equal(role.rolcreaterole, false);
      assert.equal(role.rolcanlogin, true);

      const schemaCreate = await client.query(
        "SELECT has_schema_privilege('mcp_connector', 'public', 'CREATE') AS can_create",
      );
      assert.equal(schemaCreate.rows[0].can_create, false, "mcp_connector must not have CREATE on public");

      const migPriv = await client.query(
        "SELECT has_table_privilege('mcp_connector', 'public.schema_migrations', 'SELECT') AS can_read",
      );
      assert.equal(migPriv.rows[0].can_read, false, "mcp_connector must not read schema_migrations");

      for (const tbl of BUSINESS_TABLES) {
        const priv = await client.query(
          `SELECT has_table_privilege('mcp_connector', $1, 'SELECT') AS s,
                  has_table_privilege('mcp_connector', $1, 'INSERT') AS i,
                  has_table_privilege('mcp_connector', $1, 'UPDATE') AS u,
                  has_table_privilege('mcp_connector', $1, 'DELETE') AS d,
                  has_table_privilege('mcp_connector', $1, 'TRUNCATE') AS t`,
          [tbl],
        );
        const row = priv.rows[0];
        assert.equal(row.s, true, `${tbl}: expected SELECT`);
        assert.equal(row.i, true, `${tbl}: expected INSERT`);
        assert.equal(row.u, true, `${tbl}: expected UPDATE`);
        assert.equal(row.d, true, `${tbl}: expected DELETE`);
        assert.equal(row.t, false, `${tbl}: expected TRUNCATE = false`);
      }

      const stagingPriv = await client.query(
        `SELECT has_table_privilege('mcp_connector', 'staging.flat_sales', 'SELECT') AS s,
                has_table_privilege('mcp_connector', 'staging.flat_sales', 'INSERT') AS i,
                has_table_privilege('mcp_connector', 'staging.flat_sales', 'TRUNCATE') AS t`,
      );
      assert.equal(stagingPriv.rows[0].s, true);
      assert.equal(stagingPriv.rows[0].i, false);
      assert.equal(stagingPriv.rows[0].t, false);
    } finally {
      await client.end();
    }
  },
);
