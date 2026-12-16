import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        hyperdrives: {
          HYPERDRIVE: "postgres://step11:test@127.0.0.1:5432/neondb",
        },
        kvNamespaces: ["KV"],
        d1Databases: {
          DB_SCHEMA_TMP: "00000000-0000-4000-8000-000000001111",
        },
        bindings: {
          ENVIRONMENT: "development",
          EMBEDDING_MODE: "deterministic",
          BETTER_AUTH_URL: "http://localhost:8787",
          CIMD_RELAY_URL: "http://127.0.0.1:8788/v1/nonproduction/fetch",
          BETTER_AUTH_SECRET: "step-11-test-only-better-auth-secret-32-bytes",
          MIGRATION_SECRET: "step-11-test-only-migration-secret-32-bytes",
          ENTERPRISE_DATABASE_URL:
            "postgres://step11ent:test@127.0.0.1:5432/neondb_enterprise?sslmode=require",
        },
      },
    }),
  ],
  test: {
    testTimeout: 15000,
    setupFiles: ["./test/setup.ts"],
  },
});
