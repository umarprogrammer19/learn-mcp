import { env } from "cloudflare:workers";
import migrationsSql from "../migrations/initial.sql?raw";
import relayNoncesSql from "../migrations/0002_relay_nonces.sql?raw";
import tenantsSql from "../migrations/0003_tenants.sql?raw";

function toD1ExecSql(raw: unknown): string {
  return String(raw)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join(" ");
}

await (async () => {
  await env.DB.exec(migrationsSql as string);
  await env.DB.exec(relayNoncesSql as string);
  await env.DB.exec(toD1ExecSql(tenantsSql));
  await env.DB_SCHEMA_TMP.exec(migrationsSql as string);
  await env.DB_SCHEMA_TMP.exec(relayNoncesSql as string);
  await env.DB_SCHEMA_TMP.exec(toD1ExecSql(tenantsSql));

  const now = new Date().toISOString();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)')
    .bind("step-07-regression-org", "Regression Org", "step-07-regression-org", now)
    .run();
  await env.DB
    .prepare(
      'INSERT OR IGNORE INTO "tenants" (org_id, tier, database_binding, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind("step-07-regression-org", "shared", "HYPERDRIVE", "active", now, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .bind("step-07-regression-user", "Regression User", "step-07-regression-user@example.test", 1, now, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)')
    .bind("step-07-regression-member", "step-07-regression-org", "step-07-regression-user", "admin", now)
    .run();

  await env.DB
    .prepare('INSERT OR IGNORE INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)')
    .bind("step-07-other-org", "Other Org", "step-07-other-org", now)
    .run();
  await env.DB
    .prepare(
      'INSERT OR IGNORE INTO "tenants" (org_id, tier, database_binding, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind("step-07-other-org", "shared", "HYPERDRIVE", "active", now, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .bind("step-07-other-user", "Other User", "step-07-other-user@example.test", 1, now, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)')
    .bind("step-07-other-member", "step-07-other-org", "step-07-other-user", "member", now)
    .run();
})();
