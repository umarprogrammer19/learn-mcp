import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs tests inside the Workers runtime rather than plain Node.js, using the
// same Wrangler config as the real Worker.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.dev.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "step-05-test-only-better-auth-secret-32-bytes",
          MIGRATION_SECRET: "step-05-test-only-migration-secret-32-bytes",
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
