import { z } from "zod";
import type { SqlQueryExecutor } from "./sales-queries";
import { tenantKey, type TenantContext } from "./tenant";

export const CompanySettingsSchema = z.object({
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter uppercase ISO code (e.g. USD, PKR).")
    .describe("3-letter uppercase ISO currency code."),
  fiscalYearStart: z
    .number()
    .int()
    .min(1)
    .max(12)
    .describe("Fiscal year start month (1 = January through 12 = December)."),
  salesThreshold: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .describe("Alert threshold for high-value sales."),
});

export const UpdateCompanySettingsInputSchema = CompanySettingsSchema.strict();

export type UpdateCompanySettingsInput = z.infer<typeof UpdateCompanySettingsInputSchema>;

export interface CompanySettingsRecord {
  orgId: string;
  currency: string;
  fiscalYearStart: number;
  salesThreshold: string;
  source: "cache" | "database" | "default";
}

const DEFAULT_SETTINGS = {
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: "10000.00",
} as const;

export class CompanyOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompanyOperationError";
  }
}

export async function getCompanySettings(
  env: Pick<Cloudflare.Env, "KV">,
  ctx: TenantContext,
  runForOrg: <T>(fn: (execute: SqlQueryExecutor) => Promise<T>) => Promise<T>,
): Promise<CompanySettingsRecord> {
  const cacheKey = tenantKey(ctx, "settings");

  try {
    const cached = await env.KV.get(cacheKey, "json") as {
      orgId?: unknown;
      currency?: unknown;
      fiscalYearStart?: unknown;
      salesThreshold?: unknown;
    } | null;
    if (
      cached &&
      cached.orgId === ctx.orgId &&
      typeof cached.currency === "string" &&
      typeof cached.fiscalYearStart === "number" &&
      typeof cached.salesThreshold === "string"
    ) {
      return {
        orgId: ctx.orgId,
        currency: cached.currency,
        fiscalYearStart: cached.fiscalYearStart,
        salesThreshold: cached.salesThreshold,
        source: "cache",
      };
    }
  } catch {
    // Fail safely to Neon without leaking cache or tenant details.
  }

  const rows = await runForOrg((execute) =>
    execute(
      `SELECT currency,
              fiscal_year_start,
              sales_threshold::numeric(12, 2)::text AS sales_threshold
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    ),
  );

  const row = rows[0];
  const record: CompanySettingsRecord = row
    ? {
        orgId: ctx.orgId,
        currency: String(row.currency),
        fiscalYearStart: Number(row.fiscal_year_start),
        salesThreshold: String(row.sales_threshold),
        source: "database",
      }
    : {
        orgId: ctx.orgId,
        ...DEFAULT_SETTINGS,
        source: "default",
      };

  try {
    await env.KV.put(
      cacheKey,
      JSON.stringify({
        orgId: record.orgId,
        currency: record.currency,
        fiscalYearStart: record.fiscalYearStart,
        salesThreshold: record.salesThreshold,
      }),
      { expirationTtl: 300 },
    );
  } catch {
    // Best-effort cache write; DB remains authoritative.
  }

  return record;
}

export async function updateCompanySettings(
  env: Pick<Cloudflare.Env, "KV">,
  ctx: TenantContext,
  input: UpdateCompanySettingsInput,
  runForOrg: <T>(fn: (execute: SqlQueryExecutor) => Promise<T>) => Promise<T>,
): Promise<CompanySettingsRecord> {
  if (ctx.role !== "admin") {
    throw new CompanyOperationError("Forbidden: only organization admins can update company settings.");
  }

  const thresholdText = input.salesThreshold.toFixed(2);
  const rows = await runForOrg((execute) =>
    execute(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
       VALUES ($1, $2, $3, $4::numeric(12, 2), now())
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             fiscal_year_start = EXCLUDED.fiscal_year_start,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = now()
       RETURNING currency, fiscal_year_start, sales_threshold::numeric(12, 2)::text AS sales_threshold`,
      [ctx.orgId, input.currency, input.fiscalYearStart, thresholdText],
    ),
  );

  const cacheKey = tenantKey(ctx, "settings");
  try {
    await env.KV.delete(cacheKey);
  } catch {
    // Invalidation failure does not roll back committed settings.
  }

  const row = rows[0];
  return {
    orgId: ctx.orgId,
    currency: String(row?.currency ?? input.currency),
    fiscalYearStart: Number(row?.fiscal_year_start ?? input.fiscalYearStart),
    salesThreshold: String(row?.sales_threshold ?? thresholdText),
    source: "database",
  };
}

export const InviteMemberInputSchema = z
  .object({
    email: z.string().trim().email("Valid email address is required.").max(254),
    role: z.enum(["admin", "member"]).default("member"),
  })
  .strict();

export const RemoveMemberInputSchema = z
  .object({
    memberUserId: z.string().trim().min(1).max(128).describe("User ID of the member to remove."),
  })
  .strict();

export async function inviteOrganizationMember(
  env: Pick<Cloudflare.Env, "DB">,
  ctx: TenantContext,
  input: z.infer<typeof InviteMemberInputSchema>,
) {
  if (ctx.role !== "admin") {
    throw new CompanyOperationError("Forbidden: only organization admins can invite members.");
  }

  const email = input.email.toLowerCase();

  const existingMember = await env.DB.prepare(
    `SELECT m.id
     FROM member m
     INNER JOIN user u ON u.id = m.userId
     WHERE m.organizationId = ? AND lower(u.email) = ?
     LIMIT 1`,
  )
    .bind(ctx.orgId, email)
    .first<{ id: string }>();

  if (existingMember) {
    throw new CompanyOperationError("User is already a member of this company.");
  }

  const existingInvite = await env.DB.prepare(
    `SELECT id
     FROM invitation
     WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'
     LIMIT 1`,
  )
    .bind(ctx.orgId, email)
    .first<{ id: string }>();

  if (existingInvite) {
    throw new CompanyOperationError("A pending invitation already exists for this email.");
  }

  const invitationId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await env.DB.prepare(
    `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
  )
    .bind(invitationId, ctx.orgId, email, input.role, expiresAt, now.toISOString(), ctx.userId)
    .run();

  return {
    invitationId,
    organizationId: ctx.orgId,
    email,
    role: input.role,
    status: "pending" as const,
    expiresAt,
    acceptPath: `/accept-invitation?id=${encodeURIComponent(invitationId)}`,
  };
}

export async function removeOrganizationMember(
  env: Pick<Cloudflare.Env, "DB">,
  ctx: TenantContext,
  input: z.infer<typeof RemoveMemberInputSchema>,
) {
  if (ctx.role !== "admin") {
    throw new CompanyOperationError("Forbidden: only organization admins can remove members.");
  }

  if (input.memberUserId === ctx.userId) {
    throw new CompanyOperationError("Admins cannot remove themselves from the company.");
  }

  const target = await env.DB.prepare(
    `SELECT id, role
     FROM member
     WHERE organizationId = ? AND userId = ?
     LIMIT 1`,
  )
    .bind(ctx.orgId, input.memberUserId)
    .first<{ id: string; role: string }>();

  if (!target) {
    throw new CompanyOperationError("Member not found.");
  }

  if (target.role === "admin") {
    const adminCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt
       FROM member
       WHERE organizationId = ? AND role = 'admin'`,
    )
      .bind(ctx.orgId)
      .first<{ cnt: number }>();
    if ((adminCount?.cnt ?? 0) <= 1) {
      throw new CompanyOperationError("Cannot remove the last admin from the company.");
    }
  }

  await env.DB.prepare(
    `DELETE FROM member
     WHERE organizationId = ? AND userId = ?`,
  )
    .bind(ctx.orgId, input.memberUserId)
    .run();

  return {
    organizationId: ctx.orgId,
    removedUserId: input.memberUserId,
    removed: true,
  };
}

export async function acceptOrganizationInvitation(
  env: Pick<Cloudflare.Env, "DB">,
  sessionUser: { id: string; email: string; emailVerified: boolean },
  invitationId: string,
): Promise<{ organizationId: string; role: string }> {
  if (!sessionUser.emailVerified) {
    throw new CompanyOperationError("Verified email is required to accept an invitation.");
  }

  const invite = await env.DB.prepare(
    `SELECT id, organizationId, email, role, status, expiresAt
     FROM invitation
     WHERE id = ?
     LIMIT 1`,
  )
    .bind(invitationId)
    .first<{
      id: string;
      organizationId: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: string;
    }>();

  if (!invite || invite.status !== "pending") {
    throw new CompanyOperationError("Invitation not found or no longer pending.");
  }
  if (new Date(invite.expiresAt).getTime() <= Date.now()) {
    throw new CompanyOperationError("Invitation has expired.");
  }
  if (invite.email.toLowerCase() !== sessionUser.email.toLowerCase()) {
    throw new CompanyOperationError("Signed-in email does not match the invitation.");
  }

  const role = invite.role === "admin" ? "admin" : "member";
  const now = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(crypto.randomUUID(), invite.organizationId, sessionUser.id, role, now),
    env.DB.prepare(
      `UPDATE invitation SET status = 'accepted' WHERE id = ? AND status = 'pending'`,
    ).bind(invite.id),
  ]);

  return { organizationId: invite.organizationId, role };
}
