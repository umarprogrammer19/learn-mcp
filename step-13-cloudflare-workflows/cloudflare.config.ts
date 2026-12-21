import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-13",
		compatibilityDate: "2026-12-17",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "generate-sales-report" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-13-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-13-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-13.fde-hackathon-second.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-13/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-13/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-13-auth",
				id: "6d49e535-ef4c-4be0-ac8c-687ad0b1ebf2",
			}),
			KV: bindings.kv({
				id: "af6ba32a06dd48ce9bb1f1a9908e446a",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-13",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-13-order-imports",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "generate-sales-report",
				worker: "learn-mcp-step-13",
				exportName: "GenerateSalesReportWorkflow",
			}),
		},
	},
});
