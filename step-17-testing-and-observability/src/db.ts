import { Client } from "pg";
import type { SqlQueryExecutor } from "./sales-queries";
import { redactSecrets } from "./security";
import type { TenantContext, TenantDatabaseBinding, TenantTier } from "./tenant";

export type HyperdriveEnv = {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  SHARED_DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
};

const ALLOWED_BINDING_BY_TIER: Record<TenantTier, TenantDatabaseBinding> = {
  shared: "HYPERDRIVE",
  enterprise: "HYPERDRIVE_ENTERPRISE",
};

const ALLOWED_TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);

function assertPostgresUrl(value: string | undefined, label: string): URL {
  if (!value) {
    throw new Error(`${label} connection string is not configured.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} connection string is not a valid URL.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${label} connection string must use postgres:// or postgresql://.`);
  }
  return parsed;
}

export function validateEnterpriseDirectUrl(value: string | undefined, label: string): string {
  const parsed = assertPostgresUrl(value, label);
  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  if (!sslMode || !ALLOWED_TLS_MODES.has(sslMode)) {
    throw new Error(`${label} must enforce TLS (sslmode=require, verify-ca, or verify-full).`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith(".neon.tech") && !host.includes("-pooler.")) {
    throw new Error(`${label} must use the Neon pooler endpoint (-pooler.<region>.aws.neon.tech).`);
  }
  return value!;
}

/**
 * Strictly maps a verified TenantContext to its allowlisted database route:
 * - `shared` -> `HYPERDRIVE` binding (if present) or `SHARED_DATABASE_URL` secret (direct Neon pooled TLS)
 * - `enterprise` -> `HYPERDRIVE_ENTERPRISE` binding (if present) or `ENTERPRISE_DATABASE_URL` secret (direct Neon pooled TLS)
 * Never accesses arbitrary binding names and never falls back across tiers.
 */
export function resolveTenantHyperdriveConnectionString(
  env: Partial<HyperdriveEnv> | undefined,
  ctx: Pick<TenantContext, "tier" | "databaseBinding">,
): string {
  if (ALLOWED_BINDING_BY_TIER[ctx.tier] !== ctx.databaseBinding) {
    throw new Error("Unsupported tenant tier or database binding.");
  }

  switch (ctx.databaseBinding) {
    case "HYPERDRIVE":
      if (env?.HYPERDRIVE?.connectionString) {
        assertPostgresUrl(env.HYPERDRIVE.connectionString, "HYPERDRIVE");
        return env.HYPERDRIVE.connectionString;
      }
      return validateEnterpriseDirectUrl(env?.SHARED_DATABASE_URL, "SHARED_DATABASE_URL");
    case "HYPERDRIVE_ENTERPRISE":
      if (env?.HYPERDRIVE_ENTERPRISE?.connectionString) {
        assertPostgresUrl(env.HYPERDRIVE_ENTERPRISE.connectionString, "HYPERDRIVE_ENTERPRISE");
        return env.HYPERDRIVE_ENTERPRISE.connectionString;
      }
      return validateEnterpriseDirectUrl(env?.ENTERPRISE_DATABASE_URL, "ENTERPRISE_DATABASE_URL");
    default:
      throw new Error("Unsupported tenant tier or database binding.");
  }
}

export function resolveHyperdriveConnectionString(
  env: Partial<Pick<HyperdriveEnv, "HYPERDRIVE" | "SHARED_DATABASE_URL">> | undefined,
): string {
  if (env?.HYPERDRIVE?.connectionString) {
    assertPostgresUrl(env.HYPERDRIVE.connectionString, "HYPERDRIVE");
    return env.HYPERDRIVE.connectionString;
  }
  return validateEnterpriseDirectUrl(env?.SHARED_DATABASE_URL, "SHARED_DATABASE_URL");
}

function createPgClientFromUrl(connectionString: string): Client {
  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    console.error("Neon pg client error:", redactSecrets(error.message, [connectionString]));
  });
  return client;
}

export function createNeonClient(env: Partial<Pick<Cloudflare.Env, "HYPERDRIVE">> | undefined): Client {
  return createPgClientFromUrl(resolveHyperdriveConnectionString(env));
}

export type TenantClientFactory = (connectionString: string) => Client;

async function withPgClient<T>(
  connectionString: string,
  operation: (client: Client) => Promise<T>,
  clientFactory: TenantClientFactory = createPgClientFromUrl,
): Promise<T> {
  const client = clientFactory(connectionString);
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end().catch((error: unknown) => {
      console.error(
        "Neon pg client close error:",
        redactSecrets(error instanceof Error ? error.message : "Unknown error", [connectionString]),
      );
    });
  }
}

/**
 * Tenant router: opens one Hyperdrive-backed connection for the tenant's
 * allowlisted tier/binding, scopes `app.tenant_id` to the transaction via
 * `set_config(..., true)`, commits or rolls back, and closes cleanly.
 */
export async function forTenant<T>(
  env: Partial<HyperdriveEnv>,
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  operation: (execute: SqlQueryExecutor) => Promise<T>,
  clientFactory: TenantClientFactory = createPgClientFromUrl,
): Promise<T> {
  if (!ctx.orgId || ctx.orgId.trim().length === 0) {
    throw new Error("Verified orgId is required for tenant database access.");
  }
  const connectionString = resolveTenantHyperdriveConnectionString(env, ctx);

  return withPgClient(
    connectionString,
    async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
        const execute: SqlQueryExecutor = async (sql, params = []) => {
          const result = await client.query(sql, params);
          return result.rows as Record<string, unknown>[];
        };
        const value = await operation(execute);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
    clientFactory,
  );
}

/**
 * Schema-only executor against the shared Hyperdrive binding (no business rows).
 */
export async function withNeonExecutor<T>(
  env: Partial<Pick<Cloudflare.Env, "HYPERDRIVE">>,
  operation: (execute: SqlQueryExecutor) => Promise<T>,
  clientFactory: TenantClientFactory = createPgClientFromUrl,
): Promise<T> {
  const connectionString = resolveHyperdriveConnectionString(env);
  return withPgClient(
    connectionString,
    async (client) => {
      const execute: SqlQueryExecutor = async (sql, params = []) => {
        const result = await client.query(sql, params);
        return result.rows as Record<string, unknown>[];
      };
      return operation(execute);
    },
    clientFactory,
  );
}
