import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-15",
		compatibilityDate: "2026-12-23",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-15-sales-report" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-15-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-15-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-15-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
			triggers.queue({
				name: "learn-mcp-step-15-events",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-15-events-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-15-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-15.fde-hackathon-second.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-15/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-15/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-15-auth",
				id: "494de263-d877-4a18-b407-8cd6caeb2753",
			}),
			KV: bindings.kv({
				id: "af49e099c8244c16b28fdf0486432578",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-15",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-15-order-imports",
			}),
			EVENTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-15-events",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "learn-mcp-step-15-sales-report",
				worker: "learn-mcp-step-15",
				exportName: "GenerateSalesReportWorkflow",
			}),
		},
	},
});
