import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs tests inside the Workers runtime rather than plain Node.js, using the
// same Wrangler config as the real Worker.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.dev.jsonc" } })],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});