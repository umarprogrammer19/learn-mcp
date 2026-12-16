import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-10",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-10.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-10/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-10/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-10-auth",
				id: "95a90ccf-2708-45bb-8542-587053911e5e",
			}),
			KV: bindings.kv({
				id: "04168aad829b46b49c9f4f0c56691323",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "c575ecbdc24e4e808c60336d7556c06d",
				dev: {
					connectionString:
						process.env.CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://local:local@127.0.0.1:5432/neondb",
				},
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "3293c60988aa4d74809ba180547b95c1",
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
