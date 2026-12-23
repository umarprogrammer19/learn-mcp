import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-14",
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-14-sales-report" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-14-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-14-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-14.fde-hackathon-second.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-14/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-14/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-14-auth",
				id: "0340eb7d-a69c-4e85-a7e5-ba0a6e1a10ef",
			}),
			KV: bindings.kv({
				id: "953e638c57524a7c885d34549690f1c8",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-14",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-14-order-imports",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "learn-mcp-step-14-sales-report",
				worker: "learn-mcp-step-14",
				exportName: "GenerateSalesReportWorkflow",
			}),
		},
	},
});
