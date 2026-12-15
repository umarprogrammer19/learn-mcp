import { Client } from "pg";

/**
 * Validates that DATABASE_URL is configured as a Postgres connection string
 * without ever exposing its value in error messages or logs.
 */
function assertDatabaseUrl(value: string | undefined): string {
  if (!value) {
    throw new Error("DATABASE_URL is not configured.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres:// or postgresql://.");
  }
  return value;
}

/**
 * Creates a node-postgres Client bound to Neon with an attached error listener
 * so unexpected connection drops are logged rather than crashing the request.
 */
export function createNeonClient(env: Pick<Cloudflare.Env, "DATABASE_URL">): Client {
  const connectionString = assertDatabaseUrl(env.DATABASE_URL);
  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    console.error("Neon pg client error:", error.message);
  });
  return client;
}

/**
 * Runs an operation against a short-lived Neon Client and always closes it.
 */
export async function withNeonClient<T>(
  env: Pick<Cloudflare.Env, "DATABASE_URL">,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  const client = createNeonClient(env);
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

export function createNeonQueryExecutor(
  env: Pick<Cloudflare.Env, "DATABASE_URL">,
): (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> {
  return async (sql: string, params: unknown[] = []) => {
    return withNeonClient(env, async (client) => {
      const result = await client.query(sql, params);
      return result.rows as Record<string, unknown>[];
    });
  };
}
