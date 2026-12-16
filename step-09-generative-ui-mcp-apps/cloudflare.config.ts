import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-09/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-09/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-09-auth",
				id: "084dbab4-455c-4de2-95a3-6d846b7ff48c",
			}),
			KV: bindings.kv({
				id: "667b085b080b41c99d502a5dbabf7161",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "97d28724618342aba43a49d4da1ea35d",
				dev: {
					connectionString:
						process.env.CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://local:local@127.0.0.1:5432/neondb",
				},
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "997e3d03b1b049fdae2124f471c9f4a0",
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
