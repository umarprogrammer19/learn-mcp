import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        kvNamespaces: ["KV"],
        d1Databases: {
          DB_SCHEMA_TMP: "00000000-0000-4000-8000-000000001414",
        },
        bindings: {
          ENVIRONMENT: "development",
          EMBEDDING_MODE: "deterministic",
          BETTER_AUTH_URL: "http://localhost:8787",
          CIMD_RELAY_URL: "http://127.0.0.1:8788/v1/nonproduction/fetch",
          BETTER_AUTH_SECRET: "step-14-test-only-better-auth-secret-32-bytes",
          REQUEST_STATE_SECRET: "step-16-test-only-request-state-secret-32-bytes",
          MIGRATION_SECRET: "step-14-test-only-migration-secret-32-bytes",
          SHARED_DATABASE_URL:
            "postgres://step14:test@127.0.0.1:5432/neondb?sslmode=require",
          ENTERPRISE_DATABASE_URL:
            "postgres://step14ent:test@127.0.0.1:5432/neondb_enterprise?sslmode=require",
        },
      },
    }),
  ],
  test: {
    testTimeout: 15000,
    setupFiles: ["./test/setup.ts"],
  },
});
