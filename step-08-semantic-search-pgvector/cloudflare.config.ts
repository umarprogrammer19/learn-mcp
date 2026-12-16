import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-08.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-08/fetch"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "c0400446-52f7-4912-a45f-73d914d3cd9d",
			}),
			KV: bindings.kv({
				id: "f7c904faa4c54901975baa2aecddea33",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "bacf4dc26d234ad39a164f0975f9a12c",
				dev: {
					connectionString:
						process.env.CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://local:local@127.0.0.1:5432/neondb",
				},
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "678dafa7dc874343a19753fe13f7987c",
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
