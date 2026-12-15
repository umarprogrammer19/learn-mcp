import { env } from "cloudflare:workers";
import migrationsSql from "../migrations/initial.sql?raw";
import relayNoncesSql from "../migrations/0002_relay_nonces.sql?raw";

await (async () => {
  await env.DB.exec(migrationsSql as string);
  await env.DB.exec(relayNoncesSql as string);
  await env.DB_SCHEMA_TMP.exec(migrationsSql as string);
  await env.DB_SCHEMA_TMP.exec(relayNoncesSql as string);

  const now = new Date().toISOString();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)')
    .bind("step-06-regression-org", "Regression Org", "step-06-regression-org", now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .bind("step-06-regression-user", "Regression User", "step-06-regression-user@example.test", 1, now, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)')
    .bind("step-06-regression-member", "step-06-regression-org", "step-06-regression-user", "admin", now)
    .run();
})();
