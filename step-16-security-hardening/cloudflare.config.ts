import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-16",
		compatibilityDate: "2026-12-23",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-16-sales-report" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-16-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-16-events-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-16.fde-hackathon-second.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-16/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-16/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-16-auth",
				id: "9abc0b3f-4424-467e-93c7-3405ee393125",
			}),
			KV: bindings.kv({
				id: "9b9b07dc86d742f9bd4f8370bbea3c2e",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-16",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-16-order-imports",
			}),
			EVENTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-16-events",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "learn-mcp-step-16-sales-report",
				worker: "learn-mcp-step-16",
				exportName: "GenerateSalesReportWorkflow",
			}),
		},
	},
});
