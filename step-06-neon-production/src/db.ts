import { Client } from "pg";
import type { SqlQueryExecutor } from "./sales-queries";

export type HyperdriveEnv = Pick<Cloudflare.Env, "HYPERDRIVE">;

/**
 * Validates that HYPERDRIVE.connectionString is configured as a Postgres URL
 * without ever exposing its value in error messages or logs.
 */
export function resolveHyperdriveConnectionString(env: Partial<HyperdriveEnv> | undefined): string {
  const value = env?.HYPERDRIVE?.connectionString;
  if (!value) {
    throw new Error("HYPERDRIVE connection string is not configured.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("HYPERDRIVE connection string is not a valid URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("HYPERDRIVE connection string must use postgres:// or postgresql://.");
  }
  return value;
}

/**
 * Creates a request-scoped node-postgres Client backed by Cloudflare Hyperdrive
 * with an attached error listener so unexpected drops are logged safely.
 */
export function createNeonClient(env: HyperdriveEnv): Client {
  const connectionString = resolveHyperdriveConnectionString(env);
  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    console.error("Neon pg client error:", error.message);
  });
  return client;
}

/**
 * Runs an operation against a single request-scoped Hyperdrive Client and always closes it.
 */
export async function withNeonClient<T>(
  env: HyperdriveEnv,
  operation: (client: Client) => Promise<T>,
  clientFactory: (env: HyperdriveEnv) => Client = createNeonClient,
): Promise<T> {
  const client = clientFactory(env);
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
 * Runs all queries in a single Hyperdrive-pooled transaction with `app.tenant_id`
 * scoped strictly to that transaction (`set_config(..., true)`).
 */
export async function forTenant<T>(
  env: HyperdriveEnv,
  organizationId: string,
  operation: (execute: SqlQueryExecutor) => Promise<T>,
  clientFactory: (env: HyperdriveEnv) => Client = createNeonClient,
): Promise<T> {
  if (!organizationId || organizationId.trim().length === 0) {
    throw new Error("Verified organizationId is required for tenant database access.");
  }

  return withNeonClient(
    env,
    async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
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
 * Executes a callback with a single-connection SqlQueryExecutor (no transaction-level
 * tenant setting; used for schema-only metadata inspection).
 */
export async function withNeonExecutor<T>(
  env: HyperdriveEnv,
  operation: (execute: SqlQueryExecutor) => Promise<T>,
  clientFactory: (env: HyperdriveEnv) => Client = createNeonClient,
): Promise<T> {
  return withNeonClient(
    env,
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
