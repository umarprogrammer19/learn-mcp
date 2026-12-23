import { forTenant, type HyperdriveEnv, type TenantClientFactory } from "./db";
import type { SqlQueryExecutor } from "./sales-queries";
import { collectKnownSecrets, redactSecrets } from "./security";
import type { TenantContext } from "./tenant";

export type AuditOutcome = "success" | "denied" | "rate_limited" | "error";

export interface AuditLogInput {
  env: Partial<Cloudflare.Env>;
  tenant: Pick<TenantContext, "orgId" | "userId" | "tier" | "databaseBinding">;
  toolName: string;
  outcome: AuditOutcome;
  durationMs: number;
  metadata?: Record<string, unknown>;
  dedupeKey?: string;
  executor?: SqlQueryExecutor;
  clientFactory?: TenantClientFactory;
}

const SENSITIVE_METADATA_KEY =
  /secret|token|password|authorization|cookie|email|csv|body|payload|requeststate|webhook/i;

export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> | undefined,
  knownSecrets: readonly string[] = [],
): Record<string, unknown> {
  if (!metadata) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (SENSITIVE_METADATA_KEY.test(key)) {
      continue;
    }
    if (typeof value === "string") {
      clean[key] = redactSecrets(value, knownSecrets).slice(0, 200);
    } else if (typeof value === "number" || typeof value === "boolean") {
      clean[key] = value;
    }
  }
  return clean;
}

async function buildAuditId(dedupeKey?: string): Promise<string> {
  if (!dedupeKey) {
    return crypto.randomUUID();
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dedupeKey));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `audit:${hex.slice(0, 32)}`;
}

export function hasTenantDatabaseConfig(
  env: Partial<HyperdriveEnv> | undefined,
  tenant: Pick<TenantContext, "databaseBinding">,
): boolean {
  if (!env) return false;
  if (tenant.databaseBinding === "HYPERDRIVE") {
    return Boolean(env.HYPERDRIVE?.connectionString || env.SHARED_DATABASE_URL);
  }
  return Boolean(env.HYPERDRIVE_ENTERPRISE?.connectionString || env.ENTERPRISE_DATABASE_URL);
}

/**
 * Inserts one structured, secret-free audit row into `public.audit_logs`
 * inside a tenant-scoped `forTenant` transaction (forced RLS).
 * Uses `ON CONFLICT (audit_id) DO NOTHING` when `dedupeKey` is supplied so
 * retries do not create duplicate audit rows.
 */
export async function recordAuditLog(input: AuditLogInput): Promise<{ recorded: boolean }> {
  const knownSecrets = collectKnownSecrets(input.env);
  const safeMeta = sanitizeAuditMetadata(input.metadata, knownSecrets);
  const auditId = await buildAuditId(input.dedupeKey);
  const durationMs = Math.max(0, Math.round(input.durationMs));

  const writeRow = async (execute: SqlQueryExecutor) => {
    await execute(
      `INSERT INTO public.audit_logs
         (audit_id, org_id, user_id, tool_name, outcome, duration_ms, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (audit_id) DO NOTHING`,
      [
        auditId,
        input.tenant.orgId,
        input.tenant.userId,
        input.toolName,
        input.outcome,
        durationMs,
        JSON.stringify(safeMeta),
      ],
    );
  };

  if (input.executor) {
    await writeRow(input.executor);
    return { recorded: true };
  }

  if (!input.clientFactory && !hasTenantDatabaseConfig(input.env, input.tenant)) {
    return { recorded: false };
  }

  await forTenant(
    input.env,
    input.tenant,
    writeRow,
    input.clientFactory,
  );
  return { recorded: true };
}
