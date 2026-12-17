import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-12",
		compatibilityDate: "2026-12-17",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-12-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-12-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-12.uf-firstmcp.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-12/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-12/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-12-auth",
				id: "f87e7008-433c-42a5-ab5a-62b792f4b35f",
			}),
			KV: bindings.kv({
				id: "3c233e8079d74969bbcddecb195e6dc1",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-12",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-12-order-imports",
			}),
		},
	},
});
