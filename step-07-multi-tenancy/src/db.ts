import { Client } from "pg";
import type { SqlQueryExecutor } from "./sales-queries";
import type { TenantContext, TenantDatabaseBinding, TenantTier } from "./tenant";

export type HyperdriveEnv = Pick<Cloudflare.Env, "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE">;

const ALLOWED_BINDING_BY_TIER: Record<TenantTier, TenantDatabaseBinding> = {
  shared: "HYPERDRIVE",
  enterprise: "HYPERDRIVE_ENTERPRISE",
};

function assertPostgresUrl(value: string | undefined, label: string): string {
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
  return value;
}

/**
 * Strictly maps a verified TenantContext to its allowlisted Hyperdrive binding.
 * Never accesses arbitrary binding names and never falls back from enterprise to shared.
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
      return assertPostgresUrl(env?.HYPERDRIVE?.connectionString, "HYPERDRIVE");
    case "HYPERDRIVE_ENTERPRISE":
      return assertPostgresUrl(
        env?.HYPERDRIVE_ENTERPRISE?.connectionString,
        "HYPERDRIVE_ENTERPRISE",
      );
    default:
      throw new Error("Unsupported tenant tier or database binding.");
  }
}

export function resolveHyperdriveConnectionString(
  env: Partial<Pick<Cloudflare.Env, "HYPERDRIVE">> | undefined,
): string {
  return assertPostgresUrl(env?.HYPERDRIVE?.connectionString, "HYPERDRIVE");
}

function createPgClientFromUrl(connectionString: string): Client {
  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    console.error("Neon pg client error:", error.message);
  });
  return client;
}

export function createNeonClient(env: Pick<Cloudflare.Env, "HYPERDRIVE">): Client {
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
        error instanceof Error ? error.message : "Unknown error",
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
