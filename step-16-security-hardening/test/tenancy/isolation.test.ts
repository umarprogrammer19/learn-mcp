import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import serverSource from "../../src/server.ts?raw";
import {
  CompanyOperationError,
  acceptOrganizationInvitation,
  getCompanySettings,
  inviteOrganizationMember,
  removeOrganizationMember,
  updateCompanySettings,
} from "../../src/company";
import { forTenant } from "../../src/db";
import {
  listUserCompanies,
  resolveVerifiedTenantContext,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";

const SHARED_ORG_ID = "org-shared-alpha";
const ENTERPRISE_ORG_ID = "org-enterprise-beta";
const ADMIN_USER_ID = "user-alpha-admin";
const MEMBER_USER_ID = "user-alpha-member";
const OTHER_ORG_USER_ID = "user-beta-admin";

async function seedTenancyFixtures() {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
    ).bind(ADMIN_USER_ID, "Alpha Admin", "alpha-admin@example.com"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
    ).bind(MEMBER_USER_ID, "Alpha Member", "alpha-member@example.com"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
    ).bind(OTHER_ORG_USER_ID, "Beta Admin", "beta-admin@example.com"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, datetime('now'))`,
    ).bind(SHARED_ORG_ID, "Alpha Shared", "alpha-shared"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, datetime('now'))`,
    ).bind(ENTERPRISE_ORG_ID, "Beta Enterprise", "beta-enterprise"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'admin', datetime('now'))`,
    ).bind("mem-alpha-admin", SHARED_ORG_ID, ADMIN_USER_ID),
    env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'member', datetime('now'))`,
    ).bind("mem-alpha-member", SHARED_ORG_ID, MEMBER_USER_ID),
    env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'admin', datetime('now'))`,
    ).bind("mem-beta-admin", ENTERPRISE_ORG_ID, OTHER_ORG_USER_ID),
    env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
       VALUES (?, 'shared', 'HYPERDRIVE', 'active', datetime('now'), datetime('now'))`,
    ).bind(SHARED_ORG_ID),
    env.DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
       VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', 'active', datetime('now'), datetime('now'))`,
    ).bind(ENTERPRISE_ORG_ID),
  ]);
}

describe("Step 07 multi-tenancy isolation & security suite", () => {
  it("formats tenant-scoped KV keys and Durable Object names deterministically", () => {
    const ctx = { orgId: "org-123" };
    expect(tenantKey(ctx, "settings")).toBe("org:org-123:settings");
    expect(tenantKey(ctx, "draft", "order-1")).toBe("org:org-123:draft:order-1");
    expect(tenantObjectName(ctx)).toBe("org:org-123");
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx, "bad:part")).toThrow();
  });

  it("re-checks D1 membership and role on every request, blocking removed members and demoted admins", async () => {
    await seedTenancyFixtures();

    const adminCtx = await resolveVerifiedTenantContext(env, {
      extra: { sub: ADMIN_USER_ID, orgId: SHARED_ORG_ID, role: "admin" },
    });
    expect(adminCtx).toEqual({
      orgId: SHARED_ORG_ID,
      userId: ADMIN_USER_ID,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    // Even if token claims 'admin', D1 role ('member') wins immediately.
    const demotedCtx = await resolveVerifiedTenantContext(env, {
      extra: { sub: MEMBER_USER_ID, orgId: SHARED_ORG_ID, role: "admin" },
    });
    expect(demotedCtx?.role).toBe("member");

    // Demote admin in D1 -> immediate loss of admin role even with stale token.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE id = ?")
      .bind("mem-alpha-admin")
      .run();
    try {
      const staleTokenCtx = await resolveVerifiedTenantContext(env, {
        extra: { sub: ADMIN_USER_ID, orgId: SHARED_ORG_ID, role: "admin" },
      });
      expect(staleTokenCtx?.role).toBe("member");

      await expect(
        updateCompanySettings(
          env,
          staleTokenCtx!,
          { currency: "PKR", fiscalYearStart: 7, salesThreshold: 50000 },
          async () => {
            throw new Error("should not reach database");
          },
        ),
      ).rejects.toThrow(CompanyOperationError);
    } finally {
      await env.DB.prepare("UPDATE member SET role = 'admin' WHERE id = ?")
        .bind("mem-alpha-admin")
        .run();
    }

    // Remove member in D1 -> immediate denial on next request.
    await env.DB.prepare("DELETE FROM member WHERE id = ?").bind("mem-alpha-member").run();
    try {
      const removedCtx = await resolveVerifiedTenantContext(env, {
        extra: { sub: MEMBER_USER_ID, orgId: SHARED_ORG_ID, role: "member" },
      });
      expect(removedCtx).toBeNull();
    } finally {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?, ?, ?, 'member', datetime('now'))`,
      )
        .bind("mem-alpha-member", SHARED_ORG_ID, MEMBER_USER_ID)
        .run();
    }
  });

  it("rejects unauthorized company switching and suspended/missing tenant registry entries", async () => {
    await seedTenancyFixtures();

    // Alpha user cannot switch into Beta Enterprise org.
    const crossOrgCtx = await resolveVerifiedTenantContext(env, {
      extra: { sub: ADMIN_USER_ID, orgId: ENTERPRISE_ORG_ID, role: "admin" },
    });
    expect(crossOrgCtx).toBeNull();

    // listUserCompanies returns only orgs the user belongs to.
    const alphaCompanies = await listUserCompanies(env, ADMIN_USER_ID, SHARED_ORG_ID);
    expect(alphaCompanies.map((c) => c.orgId)).toEqual([SHARED_ORG_ID]);

    // Suspended tenant fails closed.
    await env.DB.prepare("UPDATE tenants SET status = 'suspended' WHERE org_id = ?")
      .bind(SHARED_ORG_ID)
      .run();
    try {
      const suspendedCtx = await resolveVerifiedTenantContext(env, {
        extra: { sub: ADMIN_USER_ID, orgId: SHARED_ORG_ID, role: "admin" },
      });
      expect(suspendedCtx).toBeNull();
    } finally {
      await env.DB.prepare("UPDATE tenants SET status = 'active' WHERE org_id = ?")
        .bind(SHARED_ORG_ID)
        .run();
    }
  });

  it("routes shared vs enterprise tenants to separate Hyperdrives and enforces RLS even without WHERE", async () => {
    const routedUrls: string[] = [];
    const envWithBoth = {
      HYPERDRIVE: {
        connectionString: "postgresql://mcp_connector:pw@shared-neon.example.internal/neondb",
      } as unknown as Hyperdrive,
      HYPERDRIVE_ENTERPRISE: {
        connectionString: "postgresql://mcp_connector:pw@enterprise-neon.example.internal/neondb",
      } as unknown as Hyperdrive,
    };

    const ordersInDb = [
      { order_id: "ord-a-1", org_id: SHARED_ORG_ID, total: "100.00" },
      { order_id: "ord-b-9", org_id: ENTERPRISE_ORG_ID, total: "999.00" },
    ];

    const rlsMockFactory = (url: string) => {
      routedUrls.push(url);
      let activeTenant = "";
      return {
        connect: async () => {},
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes("set_config('app.tenant_id'")) {
            activeTenant = String(params?.[0] ?? "");
            return { rows: [] };
          }
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            return { rows: [] };
          }
          // Intentionally ignore SQL WHERE to prove forced RLS blocks guessed IDs!
          const guessedId = params?.[0];
          return {
            rows: ordersInDb.filter(
              (row) => row.org_id === activeTenant && (!guessedId || row.order_id === guessedId),
            ),
          };
        },
        end: async () => {},
      } as unknown as Client;
    };

    // Shared tenant A queries Beta's guessed order ID without WHERE -> blocked by RLS.
    const alphaOrders = await forTenant(
      envWithBoth,
      { orgId: SHARED_ORG_ID, tier: "shared", databaseBinding: "HYPERDRIVE" },
      (execute) => execute("SELECT * FROM public.orders", ["ord-b-9"]),
      rlsMockFactory,
    );
    expect(alphaOrders).toEqual([]);

    // Enterprise tenant B queries its own order -> routed to HYPERDRIVE_ENTERPRISE.
    const betaOrders = await forTenant(
      envWithBoth,
      { orgId: ENTERPRISE_ORG_ID, tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      (execute) => execute("SELECT * FROM public.orders", ["ord-b-9"]),
      rlsMockFactory,
    );
    expect(betaOrders).toHaveLength(1);
    expect(routedUrls).toEqual([
      "postgresql://mcp_connector:pw@shared-neon.example.internal/neondb",
      "postgresql://mcp_connector:pw@enterprise-neon.example.internal/neondb",
    ]);
  });

  it("isolates company settings KV cache per tenant and restricts writes to admins", async () => {
    const alphaAdmin: TenantContext = {
      orgId: SHARED_ORG_ID,
      userId: ADMIN_USER_ID,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const alphaMember: TenantContext = {
      ...alphaAdmin,
      userId: MEMBER_USER_ID,
      role: "member",
    };
    const betaAdmin: TenantContext = {
      orgId: ENTERPRISE_ORG_ID,
      userId: OTHER_ORG_USER_ID,
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    };

    // Update Alpha settings (invalidates cache) -> read populates org:org-shared-alpha:settings
    const saved = await updateCompanySettings(
      env,
      alphaAdmin,
      { currency: "EUR", fiscalYearStart: 4, salesThreshold: 25000 },
      async (fn) =>
        fn(async () => [
          { org_id: SHARED_ORG_ID, currency: "EUR", fiscal_year_start: 4, sales_threshold: "25000.00" },
        ]),
    );
    expect(saved.currency).toBe("EUR");
    const alphaRead = await getCompanySettings(env, alphaAdmin, async (fn) =>
      fn(async () => [
        { org_id: SHARED_ORG_ID, currency: "EUR", fiscal_year_start: 4, sales_threshold: "25000.00" },
      ]),
    );
    expect(alphaRead.currency).toBe("EUR");
    expect(await env.KV.get(tenantKey(alphaAdmin, "settings"))).toContain("EUR");
    expect(await env.KV.get(tenantKey(betaAdmin, "settings"))).toBeNull();

    // Beta reads its own settings -> never receives Alpha's cached settings
    const betaSettings = await getCompanySettings(env, betaAdmin, async (fn) =>
      fn(async () => []),
    );
    expect(betaSettings.orgId).toBe(ENTERPRISE_ORG_ID);
    expect(betaSettings.currency).toBe("USD");
    expect(betaSettings.source).toBe("default");

    // Alpha non-admin member cannot update settings
    await expect(
      updateCompanySettings(
        env,
        alphaMember,
        { currency: "GBP", fiscalYearStart: 1, salesThreshold: 1000 },
        async () => {
          throw new Error("should not run");
        },
      ),
    ).rejects.toThrow(/only organization admins/i);
  });

  it("enforces admin-only member invitations, verified matching email on accept, and cross-org removal blocks", async () => {
    await seedTenancyFixtures();

    const alphaAdmin: TenantContext = {
      orgId: SHARED_ORG_ID,
      userId: ADMIN_USER_ID,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const alphaMember: TenantContext = {
      ...alphaAdmin,
      userId: MEMBER_USER_ID,
      role: "member",
    };

    // Member cannot invite
    await expect(
      inviteOrganizationMember(env, alphaMember, { email: "new@example.com", role: "member" }),
    ).rejects.toThrow(/only organization admins/i);

    // Admin invites new@example.com
    const invite = await inviteOrganizationMember(env, alphaAdmin, {
      email: "new@example.com",
      role: "member",
    });
    expect(invite.status).toBe("pending");

    // Wrong email cannot accept
    await expect(
      acceptOrganizationInvitation(
        env,
        { id: "user-wrong", email: "wrong@example.com", emailVerified: true },
        invite.invitationId,
      ),
    ).rejects.toThrow(/does not match the invitation/i);

    // Unverified email cannot accept
    await expect(
      acceptOrganizationInvitation(
        env,
        { id: "user-new", email: "new@example.com", emailVerified: false },
        invite.invitationId,
      ),
    ).rejects.toThrow(/verified/i);

    // Admin cannot remove a member of Beta Enterprise
    await expect(
      removeOrganizationMember(env, alphaAdmin, { memberUserId: OTHER_ORG_USER_ID }),
    ).rejects.toThrow("Member not found");
  });

  it("enforces static architectural boundaries in src/server.ts", () => {
    expect(serverSource).not.toMatch(/from\s+["']pg["']/);
    expect(serverSource).not.toMatch(/\benv\.HYPERDRIVE\b/);
    expect(serverSource).not.toMatch(/\benv\.HYPERDRIVE_ENTERPRISE\b/);
    expect(serverSource).not.toMatch(/\benv\.KV\b/);
    expect(serverSource).not.toMatch(/\borg_id\b\s*:/);
    expect(serverSource).not.toMatch(/\buser_id\b\s*:/);
  });
});
