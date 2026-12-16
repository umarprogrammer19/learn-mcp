import { createAuth } from './auth';

// Explicit local-only schema migration; production requests never reach D1.
export async function handleSchemaMigration(request: Request, env: Cloudflare.Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/schema-migration" || request.method !== "POST") {
    return new Response("Not Found", { status: 404 });
  }
  const environment: string = env.ENVIRONMENT;
  if (environment !== "development") {
    return new Response("Forbidden outside local development", { status: 403 });
  }

  const expectedSecret = env.MIGRATION_SECRET;
  const suppliedSecret = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!expectedSecret || suppliedSecret !== expectedSecret) {
    return new Response("Unauthorized", { status: 403 });
  }

  try {
    const dbSchemaTmp = env.DB_SCHEMA_TMP;
    if (!dbSchemaTmp) {
      return new Response("DB_SCHEMA_TMP not configured", { status: 500 });
    }

    const auth = createAuth(env, { useSchemaTmp: true });
    const context = await auth.$context;
    await context.runMigrations();
    return new Response("Schema migration complete on DB_SCHEMA_TMP.");
  } catch (error) {
    return new Response(
      `Schema migration failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      { status: 500 },
    );
  }
}