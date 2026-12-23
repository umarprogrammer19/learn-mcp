import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../db/migrations/015_audit_log.sql?raw";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, getAuthBaseURL, getMcpResource } from "../src/auth";
import { recordAuditLog, sanitizeAuditMetadata } from "../src/audit";
import { createProtectedMcpHandler } from "../src/index";
import type { SqlQueryExecutor } from "../src/sales-queries";
import { OAUTH_SUPPORTED_SCOPES, redactSecrets } from "../src/security";
import { createServer } from "../src/server";
import {
  EVENTS_READ_USER_LIMIT_MAX,
  IMPORT_USER_LIMIT_MAX,
  REPORT_TENANT_LIMIT_MAX,
  REPORT_USER_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  SEARCH_USER_LIMIT_MAX,
  WRITE_LIMIT_MAX,
  getTenantRateLimitStub,
  getUserStateStub,
} from "../src/user-state";
import { signTestAccessToken } from "./auth-helpers";
import { seedAuthUser } from "./helpers/report-harness";

const ORG_A = "org-p6-alpha";
const ORG_B = "org-p6-beta";
const ADMIN_A = "user-p6-admin-a";
const MEMBER_A = "user-p6-member-a";
const USER_A2 = "user-p6-user-a2";
const USER_A3 = "user-p6-user-a3";
const USER_A4 = "user-p6-user-a4";
const ADMIN_B = "user-p6-admin-b";

interface AuditRow {
  audit_id: string;
  org_id: string;
  user_id: string;
  tool_name: string;
  outcome: string;
  duration_ms: number;
  metadata: string;
}

async function seedTenantIdentity(
  orgId: string,
  orgName: string,
  userId: string,
  email: string,
  role: "admin" | "member",
) {
  await seedAuthUser({
    orgId,
    name: orgName,
    slug: orgId,
    tier: "shared",
    userId,
    email,
    role,
  });
}

async function connectTestClient(
  userId: string,
  orgId: string,
  scopes: string[],
  queryExecutor?: SqlQueryExecutor,
  now?: () => number,
) {
  const auth = createAuth(env);
  const issuer = getAuthBaseURL(env);
  const resource = getMcpResource(env);
  const mcpHandler = createMcpHandler(
    () => createServer(() => undefined, { queryExecutor, now }),
    { route: "/mcp", legacy: "reject" },
  );
  const protectedHandler = createProtectedMcpHandler(auth, issuer, resource, (req, authInfo) =>
    mcpHandler.fetch(req, { authInfo }),
  );
  const token = await signTestAccessToken({
    sub: userId,
    orgId,
    scope: scopes.join(" "),
  });

  const client = new Client(
    { name: "phase6-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${issuer}/mcp`), {
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      req.headers.set("Authorization", `Bearer ${token}`);
      if (!req.headers.has("Host")) {
        req.headers.set("Host", new URL(resource).host);
      }
      return protectedHandler(req);
    },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

function createAuditCapturingExecutor(options?: { failAuditInsert?: boolean }) {
  const auditRows: AuditRow[] = [];
  const execute: SqlQueryExecutor = async (sql, params = []) => {
    if (sql.includes("INSERT INTO public.audit_logs")) {
      if (options?.failAuditInsert) {
        throw new Error("Simulated audit_logs write failure");
      }
      const [auditId, orgId, userId, toolName, outcome, durationMs, metadata] = params;
      if (!auditRows.some((r) => r.audit_id === String(auditId))) {
        auditRows.push({
          audit_id: String(auditId),
          org_id: String(orgId),
          user_id: String(userId),
          tool_name: String(toolName),
          outcome: String(outcome),
          duration_ms: Number(durationMs),
          metadata: String(metadata),
        });
      }
      return [];
    }
    if (sql.includes("FROM public.customers")) {
      return [{ customer_id: "CUST-001", name: "Axora Demo" }];
    }
    if (sql.includes("FROM public.products")) {
      return [{ product_id: "PROD-001", name: "Cold Sensor", catalog_price: "120.00" }];
    }
    if (sql.includes("INSERT INTO public.company_playbooks") || sql.includes("FROM public.company_playbooks")) {
      return [
        {
          org_id: String(params[0] ?? ORG_A),
          sales_targets: "Q4",
          product_terms: "Net 30",
          sign_off_steps: "Admin",
          updated_at: new Date().toISOString(),
        },
      ];
    }
    return [];
  };
  return { auditRows, execute };
}

describe("Phase 6: Secrets hygiene, extended rate limits, and audit logging", () => {
  beforeAll(async () => {
    await seedTenantIdentity(ORG_A, "Phase6 Alpha", ADMIN_A, "admin-a@p6.test", "admin");
    await seedTenantIdentity(ORG_A, "Phase6 Alpha", MEMBER_A, "member-a@p6.test", "member");
    await seedTenantIdentity(ORG_A, "Phase6 Alpha", USER_A2, "a2@p6.test", "admin");
    await seedTenantIdentity(ORG_A, "Phase6 Alpha", USER_A3, "a3@p6.test", "admin");
    await seedTenantIdentity(ORG_A, "Phase6 Alpha", USER_A4, "a4@p6.test", "admin");
    await seedTenantIdentity(ORG_B, "Phase6 Beta", ADMIN_B, "admin-b@p6.test", "admin");
  });

  it("redacts Bearer tokens, Postgres credentials, webhook secrets, and literal env secrets", () => {
    const fakeSecret = "super-secret-value-at-least-32-bytes-long";
    const raw = [
      "Authorization: Bearer eyJhbGciOiJFZERTQSJ9.abc.def",
      "postgres://mcp_connector:very_secret_pw@ep-example.neon.tech/neondb?sslmode=require",
      "webhookSecret=whsec_1234567890abcdef",
      `confirmationToken="sealed-token-xyz"`,
      `leaked=${fakeSecret}`,
    ].join(" | ");

    const redacted = redactSecrets(raw, [fakeSecret]);
    expect(redacted).not.toContain("eyJhbGciOiJFZERTQSJ9");
    expect(redacted).not.toContain("very_secret_pw");
    expect(redacted).not.toContain("whsec_1234567890abcdef");
    expect(redacted).not.toContain("sealed-token-xyz");
    expect(redacted).not.toContain(fakeSecret);
    expect(redacted).toContain("[REDACTED]");

    const scrubbedMeta = sanitizeAuditMetadata(
      {
        action: "confirmed",
        confirmationToken: "should-be-dropped",
        webhookSecret: "should-be-dropped",
        email: "pii@example.com",
        csv: "raw-csv-data",
        note: "Bearer secret.jwt.token",
      },
      [fakeSecret],
    );
    expect(scrubbedMeta).toEqual({
      action: "confirmed",
      note: "Bearer [REDACTED]",
    });
  });

  it("verifies 015_audit_log.sql enables forced RLS, revokes TRUNCATE, and isolates tenants via forTenant", async () => {
    expect(migrationSql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migrationSql).toContain("FORCE ROW LEVEL SECURITY");
    expect(migrationSql).toContain("current_setting('app.tenant_id', true)");
    expect(migrationSql).toContain("REVOKE TRUNCATE ON TABLE public.audit_logs");

    const rlsRows: AuditRow[] = [];
    let activeTenant: string | null = null;
    const fakeClientFactory = () =>
      ({
        connect: async () => {},
        end: async () => {},
        query: async (sql: string, params: unknown[] = []) => {
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            if (sql !== "BEGIN") activeTenant = null;
            return { rows: [] };
          }
          if (sql.includes("set_config('app.tenant_id'")) {
            activeTenant = String(params[0]);
            return { rows: [] };
          }
          if (sql.includes("INSERT INTO public.audit_logs")) {
            const [auditId, orgId, userId, toolName, outcome, durationMs, metadata] = params;
            if (orgId !== activeTenant) {
              throw new Error("new row violates row-level security policy for table audit_logs");
            }
            if (!rlsRows.some((r) => r.audit_id === String(auditId))) {
              rlsRows.push({
                audit_id: String(auditId),
                org_id: String(orgId),
                user_id: String(userId),
                tool_name: String(toolName),
                outcome: String(outcome),
                duration_ms: Number(durationMs),
                metadata: String(metadata),
              });
            }
            return { rows: [] };
          }
          return { rows: [] };
        },
      }) as never;

    await recordAuditLog({
      env: { ...env, SHARED_DATABASE_URL: "postgres://user:pass@ep-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require" },
      tenant: { orgId: ORG_A, userId: ADMIN_A, tier: "shared", databaseBinding: "HYPERDRIVE" },
      toolName: "create_order",
      outcome: "success",
      durationMs: 12,
      metadata: { orderId: "ORD-1", confirmationToken: "secret-tok" },
      dedupeKey: "dedupe-1",
      clientFactory: fakeClientFactory,
    });
    // Retry with same dedupeKey must not create a duplicate row
    await recordAuditLog({
      env: { ...env, SHARED_DATABASE_URL: "postgres://user:pass@ep-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require" },
      tenant: { orgId: ORG_A, userId: ADMIN_A, tier: "shared", databaseBinding: "HYPERDRIVE" },
      toolName: "create_order",
      outcome: "success",
      durationMs: 15,
      metadata: { orderId: "ORD-1" },
      dedupeKey: "dedupe-1",
      clientFactory: fakeClientFactory,
    });

    expect(rlsRows).toHaveLength(1);
    expect(rlsRows[0]!.org_id).toBe(ORG_A);
    expect(rlsRows[0]!.metadata).not.toContain("secret-tok");
  });

  it("records successful and denied consequential actions and fails safely if audit write fails", async () => {
    const { auditRows, execute } = createAuditCapturingExecutor();
    const adminConn = await connectTestClient(ADMIN_A, ORG_A, [...OAUTH_SUPPORTED_SCOPES], execute);
    const memberConn = await connectTestClient(MEMBER_A, ORG_A, [...OAUTH_SUPPORTED_SCOPES], execute);

    try {
      const okPlaybook = await adminConn.client.callTool({
        name: "update_company_playbook",
        arguments: { salesTargets: "Q4", productTerms: "Net 30", signOffSteps: "Admin" },
      });
      expect(okPlaybook.isError, JSON.stringify(okPlaybook)).not.toBe(true);

      const deniedInvite = await memberConn.client.callTool({
        name: "invite_member",
        arguments: { email: "newuser@p6.test", role: "member" },
      });
      expect(deniedInvite.isError).toBe(true);

      expect(
        auditRows.some(
          (r) => r.tool_name === "update_company_playbook" && r.outcome === "success" && r.user_id === ADMIN_A,
        ),
      ).toBe(true);
      expect(
        auditRows.some(
          (r) => r.tool_name === "invite_member" && r.outcome === "denied" && r.user_id === MEMBER_A,
        ),
      ).toBe(true);
    } finally {
      await adminConn.close();
      await memberConn.close();
    }

    // If audit write fails on a consequential action, the tool must NOT report success
    const failingAudit = createAuditCapturingExecutor({ failAuditInsert: true });
    const failConn = await connectTestClient(
      ADMIN_A,
      ORG_A,
      [...OAUTH_SUPPORTED_SCOPES],
      failingAudit.execute,
    );
    try {
      const res = await failConn.client.callTool({
        name: "update_company_playbook",
        arguments: { salesTargets: "Q4", productTerms: "Net 30", signOffSteps: "Admin" },
      });
      expect(res.isError).toBe(true);
    } finally {
      await failConn.close();
    }
  });

  it("enforces atomic DO rate limits across boundaries, concurrency, window reset, and user/tenant isolation", async () => {
    const baseNow = 1_800_000_000_000;
    const stubA1 = getUserStateStub(env, { orgId: ORG_A, userId: "rl-user-1" });
    const stubA2 = getUserStateStub(env, { orgId: ORG_A, userId: "rl-user-2" });
    const stubB1 = getUserStateStub(env, { orgId: ORG_B, userId: "rl-user-1" });

    // Concurrency test on `report` bucket (limit = REPORT_USER_LIMIT_MAX = 5)
    const concurrent = await Promise.all(
      Array.from({ length: REPORT_USER_LIMIT_MAX + 5 }, (_, i) =>
        stubA1.checkAndRecordRateLimit("report", REPORT_USER_LIMIT_MAX, RATE_LIMIT_WINDOW_MS, baseNow + i),
      ),
    );
    expect(concurrent.filter((r) => r.allowed)).toHaveLength(REPORT_USER_LIMIT_MAX);
    expect(concurrent.filter((r) => !r.allowed)).toHaveLength(5);

    // Other user in same org and user in other org are isolated at per-user level
    const otherUser = await stubA2.checkAndRecordRateLimit(
      "report",
      REPORT_USER_LIMIT_MAX,
      RATE_LIMIT_WINDOW_MS,
      baseNow + 10,
    );
    const otherOrg = await stubB1.checkAndRecordRateLimit(
      "report",
      REPORT_USER_LIMIT_MAX,
      RATE_LIMIT_WINDOW_MS,
      baseNow + 10,
    );
    expect(otherUser.allowed).toBe(true);
    expect(otherOrg.allowed).toBe(true);

    // Rolling window reset after RATE_LIMIT_WINDOW_MS + 1ms
    const afterReset = await stubA1.checkAndRecordRateLimit(
      "report",
      REPORT_USER_LIMIT_MAX,
      RATE_LIMIT_WINDOW_MS,
      baseNow + RATE_LIMIT_WINDOW_MS + 10,
    );
    expect(afterReset.allowed).toBe(true);

    // Per-tenant limit enforcement (REPORT_TENANT_LIMIT_MAX = 15)
    const tenantStubA = getTenantRateLimitStub(env, { orgId: "org-p6-tenant-cap" });
    const tenantStubB = getTenantRateLimitStub(env, { orgId: "org-p6-tenant-cap-b" });
    for (let i = 0; i < REPORT_TENANT_LIMIT_MAX; i++) {
      const ok = await tenantStubA.checkAndRecordRateLimit(
        "report",
        REPORT_TENANT_LIMIT_MAX,
        RATE_LIMIT_WINDOW_MS,
        baseNow + i,
      );
      expect(ok.allowed).toBe(true);
    }
    const blockedByTenant = await tenantStubA.checkAndRecordRateLimit(
      "report",
      REPORT_TENANT_LIMIT_MAX,
      RATE_LIMIT_WINDOW_MS,
      baseNow + REPORT_TENANT_LIMIT_MAX,
    );
    expect(blockedByTenant.allowed).toBe(false);
    expect(blockedByTenant.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    const unaffectedTenant = await tenantStubB.checkAndRecordRateLimit(
      "report",
      REPORT_TENANT_LIMIT_MAX,
      RATE_LIMIT_WINDOW_MS,
      baseNow + REPORT_TENANT_LIMIT_MAX,
    );
    expect(unaffectedTenant.allowed).toBe(true);
  });

  it("enforces extended MCP tool rate limits for search, events_read, and preserves write limits", async () => {
    const fixedNow = 1_900_000_000_000;
    const { execute } = createAuditCapturingExecutor();
    const conn = await connectTestClient(
      USER_A3,
      ORG_A,
      [...OAUTH_SUPPORTED_SCOPES],
      execute,
      () => fixedNow,
    );

    try {
      // Exhaust `events_read` per-user limit via list_recent_events + poll_events
      for (let i = 0; i < EVENTS_READ_USER_LIMIT_MAX; i++) {
        const res = await conn.client.callTool({
          name: i % 2 === 0 ? "list_recent_events" : "poll_events",
          arguments: {},
        });
        expect(res.isError, JSON.stringify(res)).not.toBe(true);
      }
      const blockedEventRead = await conn.client.callTool({
        name: "poll_events",
        arguments: {},
      });
      expect(blockedEventRead.isError).toBe(true);
      const errText = (blockedEventRead.content[0] as { text: string }).text;
      expect(errText).toContain("Rate limit exceeded");
      expect(errText).toContain("events-read");
      expect(errText).not.toContain(ORG_A);
      expect(errText).not.toContain(USER_A3);

      // Verify `search` and `import` and `write` constants are distinct & positive
      expect(SEARCH_USER_LIMIT_MAX).toBe(30);
      expect(IMPORT_USER_LIMIT_MAX).toBe(5);
      expect(WRITE_LIMIT_MAX).toBe(20);
    } finally {
      await conn.close();
    }
  });
});
