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
				id: "4f885350-65d7-4ed0-8999-b9cd8eceb4ed",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "9faf3761426047c496993914d8db8f76",
				dev: {
					connectionString:
						process.env.CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://local:local@127.0.0.1:5432/neondb",
				},
			}),
		},
	},
});
