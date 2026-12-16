import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-07.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-07/fetch"),
			DB: bindings.d1({
				name: "learn-mcp-step-07-auth",
				id: "d1c8c71e-940a-40a2-8321-ba10f4dc8877",
			}),
			KV: bindings.kv({
				id: "f1e82e00486b4995a200c672d6fe38de",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "a0c665e5dee64fa79992f35f778fef6c",
				dev: {
					connectionString:
						process.env.CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://local:local@127.0.0.1:5432/neondb",
				},
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "b679ee6e69904ad4a858a8b51b85c0fa",
				dev: {
					connectionString:
						process.env.ENTERPRISE_CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
						"postgres://enterprise:enterprise@127.0.0.1:5432/neondb_enterprise",
				},
			}),
		},
	},
});
