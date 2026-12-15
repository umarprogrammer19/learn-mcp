import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-06/fetch"),
			DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				id: "00000000-0000-4000-8000-000000000006",
			}),
		},
	},
});
