import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        hyperdrives: {
          HYPERDRIVE: "postgres://step08:test@127.0.0.1:5432/neondb",
          HYPERDRIVE_ENTERPRISE: "postgres://step08ent:test@127.0.0.1:5432/neondb_enterprise",
        },
        kvNamespaces: ["KV"],
        d1Databases: {
          DB_SCHEMA_TMP: "00000000-0000-4000-8000-000000000808",
        },
        bindings: {
          ENVIRONMENT: "development",
          EMBEDDING_MODE: "deterministic",
          BETTER_AUTH_URL: "http://localhost:8787",
          CIMD_RELAY_URL: "http://127.0.0.1:8788/v1/nonproduction/fetch",
          BETTER_AUTH_SECRET: "step-08-test-only-better-auth-secret-32-bytes",
          MIGRATION_SECRET: "step-08-test-only-migration-secret-32-bytes",
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
