
export interface Membership {
  organizationId: string;
  role: string;
}

export interface VerifiedAuthInfo {
  extra?: Record<string, unknown>;
  resource?: URL;
}

export interface VerifiedTenantContext {
  userId: string;
  organizationId: string;
  role: "admin" | "member";
}

function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128;
}

/**
 * Resolve and revalidate the tenant context from verified MCP AuthInfo.
 * Membership is checked against D1 on every operation; a stale JWT org claim
 * or missing membership therefore fails closed.
 */
export async function resolveVerifiedTenantContext(
  env: Cloudflare.Env,
  authInfo: VerifiedAuthInfo | undefined,
): Promise<VerifiedTenantContext | null> {
  const extra = authInfo?.extra;
  const userId = extra?.sub;
  const organizationId = extra?.orgId;
  if (!validIdentifier(userId) || !validIdentifier(organizationId)) return null;

  const row = await env.DB.prepare(
    `SELECT m.organizationId, m.role
     FROM member m
     INNER JOIN organization o ON o.id = m.organizationId
     WHERE m.userId = ? AND m.organizationId = ? LIMIT 1`,
  )
    .bind(userId, organizationId)
    .first<{ organizationId: string; role: string }>();

  if (!row || row.organizationId !== organizationId) return null;
  if (row.role !== "admin" && row.role !== "member") return null;

  return {
    userId,
    organizationId,
    role: row.role,
  };
}

export interface OrganizationMember {
  userId: string;
  name: string;
  role: "admin" | "member";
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
      role: row.role,
    })) as OrganizationMember[];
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
 * Returns the organization id (existing or newly created).
 *
 * Partial D1 failures are allowed to propagate; callers catch and retry.
 */
export async function ensurePersonalOrganization(
  env: Cloudflare.Env,
  userId: string,
): Promise<string | null> {
  // Check for existing membership first (idempotent).
  const existing = await resolveActiveMembership(env, userId);
  if (existing) return existing.organizationId;

  // Create organization + member. D1 has no transactions; do best-effort
  // with existence checks to allow retry on partial failure.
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

  return orgId;
}