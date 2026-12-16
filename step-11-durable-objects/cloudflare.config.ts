import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-11",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-11/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-11/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "de772940-371c-4d6d-bb7f-cb6c6f7d3eb9",
			}),
			KV: bindings.kv({
				id: "ee541fe35b4940b5b197a5ca3422a1d6",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "3a8568a4f5fb4e15b28193ad0c45fe14",
				dev: {
					connectionString:
						process.env.CONNECTOR_DATABASE_URL ??
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://local:local@127.0.0.1:5432/neondb",
				},
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-11",
				exportName: "UserState",
			}),
		},
	},
});
