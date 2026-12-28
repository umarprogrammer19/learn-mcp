export type TenantTier = "shared" | "enterprise";
export type TenantDatabaseBinding = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
export type TenantRole = "admin" | "member";

export interface Membership {
  organizationId: string;
  role: string;
}

export interface VerifiedAuthInfo {
  extra?: Record<string, unknown>;
  resource?: URL;
}

export interface TenantContext {
  orgId: string;
  userId: string;
  role: TenantRole;
  tier: TenantTier;
  databaseBinding: TenantDatabaseBinding;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

const EXPECTED_BINDING_FOR_TIER: Record<TenantTier, TenantDatabaseBinding> = {
  shared: "HYPERDRIVE",
  enterprise: "HYPERDRIVE_ENTERPRISE",
};

function validIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 128 &&
    !value.includes(":") &&
    !/\s/.test(value)
  );
}

/**
 * Builds a tenant-scoped KV/cache key: `org:<orgId>:<part1>:<part2>...`.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  if (!validIdentifier(ctx.orgId)) {
    throw new Error("Invalid orgId for tenantKey.");
  }
  if (parts.length === 0) {
    throw new Error("At least one key part is required for tenantKey.");
  }
  const cleanParts = parts.map((part) => {
    const trimmed = part.trim();
    if (!trimmed || trimmed.includes(":")) {
      throw new Error("Invalid key segment for tenantKey.");
    }
    return trimmed;
  });
  return `org:${ctx.orgId}:${cleanParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object name: `org:<orgId>`.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId">): string {
  if (!validIdentifier(ctx.orgId)) {
    throw new Error("Invalid orgId for tenantObjectName.");
  }
  return `org:${ctx.orgId}`;
}

/**
 * Builds a per-user, tenant-scoped Durable Object name: `org:<orgId>:user:<userId>`.
 * Never derived from tool input.
 */
export function tenantUserObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
): string {
  if (!validIdentifier(ctx.orgId) || !validIdentifier(ctx.userId)) {
    throw new Error("Invalid orgId or userId for tenantUserObjectName.");
  }
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Resolves and revalidates `{ orgId, userId, role, tier, databaseBinding }` from
 * verified MCP AuthInfo against D1 `member`, `organization`, and `tenants` on
 * EVERY request. Removed members, demoted admins, or suspended/invalid tenants
 * take effect immediately on the next call.
 */
export async function resolveVerifiedTenantContext(
  env: Cloudflare.Env,
  authInfo: VerifiedAuthInfo | undefined,
): Promise<TenantContext | null> {
  const extra = authInfo?.extra;
  const userId = extra?.sub;
  const orgId = extra?.orgId;
  if (!validIdentifier(userId) || !validIdentifier(orgId)) return null;

  const row = await env.DB.prepare(
    `SELECT m.organizationId AS orgId,
            m.role AS role,
            t.tier AS tier,
            t.database_binding AS databaseBinding,
            t.status AS status
     FROM member m
     INNER JOIN organization o ON o.id = m.organizationId
     INNER JOIN tenants t ON t.org_id = o.id
     WHERE m.userId = ? AND m.organizationId = ?
     LIMIT 1`,
  )
    .bind(userId, orgId)
    .first<{
      orgId: string;
      role: string;
      tier: string;
      databaseBinding: string;
      status: string;
    }>();

  if (!row || row.orgId !== orgId) return null;
  if (row.status !== "active") return null;
  if (row.role !== "admin" && row.role !== "member") return null;
  if (row.tier !== "shared" && row.tier !== "enterprise") return null;
  if (EXPECTED_BINDING_FOR_TIER[row.tier] !== row.databaseBinding) return null;

  return {
    orgId,
    userId,
    role: row.role,
    tier: row.tier,
    databaseBinding: row.databaseBinding,
  };
}

export interface OrganizationMember {
  userId: string;
  name: string;
  role: TenantRole;
}

export async function listOrganizationMembers(
  env: Cloudflare.Env,
  organizationId: string,
): Promise<OrganizationMember[]> {
  const rows = await env.DB.prepare(
    `SELECT u.id AS userId, u.name AS name, m.role AS role
     FROM member m
     INNER JOIN user u ON u.id = m.userId
     WHERE m.organizationId = ?
     ORDER BY u.name ASC, u.id ASC`,
  )
    .bind(organizationId)
    .all<{ userId: string; name: string; role: string }>();

  return rows.results
    .filter((row) => row.role === "admin" || row.role === "member")
    .map((row) => ({
      userId: row.userId,
      name: row.name,
      role: row.role as TenantRole,
    }));
}

export interface UserCompanySummary {
  orgId: string;
  name: string;
  slug: string;
  role: TenantRole;
  tier: TenantTier;
  isCurrent: boolean;
}

export async function listUserCompanies(
  env: Cloudflare.Env,
  userId: string,
  currentOrgId: string,
): Promise<UserCompanySummary[]> {
  const rows = await env.DB.prepare(
    `SELECT o.id AS orgId,
            o.name AS name,
            o.slug AS slug,
            m.role AS role,
            t.tier AS tier
     FROM member m
     INNER JOIN organization o ON o.id = m.organizationId
     INNER JOIN tenants t ON t.org_id = o.id
     WHERE m.userId = ? AND t.status = 'active'
     ORDER BY o.name ASC, o.id ASC`,
  )
    .bind(userId)
    .all<{
      orgId: string;
      name: string;
      slug: string;
      role: string;
      tier: string;
    }>();

  return rows.results
    .filter(
      (r) =>
        (r.role === "admin" || r.role === "member") &&
        (r.tier === "shared" || r.tier === "enterprise"),
    )
    .map((r) => ({
      orgId: r.orgId,
      name: r.name,
      slug: r.slug,
      role: r.role as TenantRole,
      tier: r.tier as TenantTier,
      isCurrent: r.orgId === currentOrgId,
    }));
}

/**
 * Resolve the user's current (active) membership from D1.
 * Re-checked on every protected call; never cached in the JWT.
 */
export async function resolveActiveMembership(
  env: Cloudflare.Env,
  userId: string,
): Promise<Membership | null> {
  const row = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1",
  )
    .bind(userId)
    .first<{ organizationId: string; role: string }>();
  if (!row) return null;
  return { organizationId: row.organizationId, role: row.role };
}

/**
 * Idempotent first-user personal-organization creation.
 * Registers the new organization as an active shared-tier tenant.
 */
export async function ensurePersonalOrganization(
  env: Cloudflare.Env,
  userId: string,
): Promise<string | null> {
  const existing = await resolveActiveMembership(env, userId);
  if (existing) return existing.organizationId;

  const orgId = crypto.randomUUID();
  const now = new Date().toISOString();

  await env.DB.prepare(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
  )
    .bind(orgId, "Personal", `personal-${userId.slice(0, 8)}`, now)
    .run();

  await env.DB.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), orgId, userId, "admin", now)
    .run();

  await env.DB.prepare(
    `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding, status, created_at, updated_at)
     VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?)`,
  )
    .bind(orgId, now, now)
    .run();

  return orgId;
}
