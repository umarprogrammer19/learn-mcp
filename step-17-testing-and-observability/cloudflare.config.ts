import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-17",
		compatibilityDate: "2026-12-23",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
			redactQueryString: true,
			logs: {
				enabled: true,
				invocationLogs: true,
			},
			traces: {
				enabled: true,
				headSamplingRate: 1,
			},
		},
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-17-sales-report" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-17-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
			triggers.queue({
				name: "learn-mcp-step-17-events",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 5,
				deadLetterQueue: "learn-mcp-step-17-events-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-17-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.fde-hackathon-second.workers.dev"),
			CIMD_RELAY_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-17/fetch"),
			PASSWORD_KDF_URL: bindings.text("https://step-04-cimd-node-relay.onrender.com/v1/step-17/kdf"),
			AI: bindings.ai(),
			DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "55b397bb-8d9f-4e3e-9636-e409b545cf2c",
			}),
			KV: bindings.kv({
				id: "9fda5b845f4b412cb58d61a4bf2dd172",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-17",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-17-order-imports",
			}),
			EVENTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-17-events",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "learn-mcp-step-17-sales-report",
				worker: "learn-mcp-step-17",
				exportName: "GenerateSalesReportWorkflow",
			}),
		},
	},
});
