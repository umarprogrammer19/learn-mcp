import { bindings, defineConfig, exports, triggers } from "cf/config";

interface EnvProfile {
	workerName: string;
	environment: "development" | "staging" | "production";
	betterAuthUrl: string;
	cimdRelayUrl: string;
	passwordKdfUrl: string;
	d1Name: string;
	/** Placeholder UUID until Phase 4 provisioning replaces it with the real D1 UUID. */
	d1Id: string;
	/** Placeholder ID until Phase 4 provisioning replaces it with the real KV namespace ID. */
	kvId: string;
	orderImportsQueue: string;
	orderImportsDlq: string;
	eventsQueue: string;
	eventsDlq: string;
	workflowName: string;
}

const ENV_PROFILES: Record<"dev" | "staging" | "production", EnvProfile> = {
	dev: {
		workerName: "learn-mcp-step-18-dev",
		environment: "development",
		betterAuthUrl: "http://localhost:8787",
		cimdRelayUrl: "https://step-04-cimd-node-relay.onrender.com/v1/nonproduction/fetch",
		passwordKdfUrl: "https://step-04-cimd-node-relay.onrender.com/v1/nonproduction/kdf",
		d1Name: "learn-mcp-step-18-dev-auth",
		d1Id: "00000000-0000-0000-0000-000000000180",
		kvId: "00000000000000000000000000000180",
		orderImportsQueue: "learn-mcp-step-18-dev-order-imports",
		orderImportsDlq: "learn-mcp-step-18-dev-order-imports-dlq",
		eventsQueue: "learn-mcp-step-18-dev-events",
		eventsDlq: "learn-mcp-step-18-dev-events-dlq",
		workflowName: "learn-mcp-step-18-dev-sales-report",
	},
	staging: {
		workerName: "learn-mcp-step-18-staging",
		environment: "staging",
		betterAuthUrl: "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev",
		cimdRelayUrl: "https://step-04-cimd-node-relay.onrender.com/v1/step-18-staging/fetch",
		passwordKdfUrl: "https://step-04-cimd-node-relay.onrender.com/v1/step-18-staging/kdf",
		d1Name: "learn-mcp-step-18-staging-auth",
		d1Id: "94bf0f4f-8f0e-49ee-a340-de9d4a50d51b",
		kvId: "79fd45604f704b049604be4aaac214bf",
		orderImportsQueue: "learn-mcp-step-18-staging-order-imports",
		orderImportsDlq: "learn-mcp-step-18-staging-order-imports-dlq",
		eventsQueue: "learn-mcp-step-18-staging-events",
		eventsDlq: "learn-mcp-step-18-staging-events-dlq",
		workflowName: "learn-mcp-step-18-staging-sales-report",
	},
	production: {
		workerName: "learn-mcp-step-18",
		environment: "production",
		betterAuthUrl: "https://learn-mcp-step-18.fde-hackathon-second.workers.dev",
		cimdRelayUrl: "https://step-04-cimd-node-relay.onrender.com/v1/step-18/fetch",
		passwordKdfUrl: "https://step-04-cimd-node-relay.onrender.com/v1/step-18/kdf",
		d1Name: "learn-mcp-step-18-auth",
		d1Id: "251edde2-261d-4f0b-911a-6249d5b3fc2a",
		kvId: "d2deaad2c7a54a159defa0cdc3390f7f",
		orderImportsQueue: "learn-mcp-step-18-order-imports",
		orderImportsDlq: "learn-mcp-step-18-order-imports-dlq",
		eventsQueue: "learn-mcp-step-18-events",
		eventsDlq: "learn-mcp-step-18-events-dlq",
		workflowName: "learn-mcp-step-18-sales-report",
	},
};

function resolveProfile(mode: string | undefined): EnvProfile {
	switch (mode) {
		case undefined:
		case "dev":
		case "development":
		case "test":
			return ENV_PROFILES.dev;
		case "staging":
			return ENV_PROFILES.staging;
		case "production":
			return ENV_PROFILES.production;
		default:
			throw new Error(
				`Unsupported Cloudflare mode "${mode}". Expected one of: dev, development, test, staging, production.`,
			);
	}
}

export default defineConfig(({ mode }) => {
	const profile = resolveProfile(mode);

	return {
		worker: {
			name: profile.workerName,
			compatibilityDate: "2026-12-24",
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
				GenerateSalesReportWorkflow: exports.workflow({ name: profile.workflowName }),
			},
			triggers: [
				triggers.queue({
					name: profile.orderImportsQueue,
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 3,
					retryDelay: 5,
					deadLetterQueue: profile.orderImportsDlq,
				}),
				triggers.queue({
					name: profile.orderImportsDlq,
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 1,
				}),
				triggers.queue({
					name: profile.eventsQueue,
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 3,
					retryDelay: 5,
					deadLetterQueue: profile.eventsDlq,
				}),
				triggers.queue({
					name: profile.eventsDlq,
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 1,
				}),
			],
			env: {
				ENVIRONMENT: bindings.text(profile.environment),
				BETTER_AUTH_URL: bindings.text(profile.betterAuthUrl),
				CIMD_RELAY_URL: bindings.text(profile.cimdRelayUrl),
				PASSWORD_KDF_URL: bindings.text(profile.passwordKdfUrl),
				ORDER_IMPORTS_QUEUE_NAME: bindings.text(profile.orderImportsQueue),
				ORDER_IMPORTS_DLQ_NAME: bindings.text(profile.orderImportsDlq),
				EVENTS_QUEUE_NAME: bindings.text(profile.eventsQueue),
				EVENTS_DLQ_NAME: bindings.text(profile.eventsDlq),
				AI: bindings.ai(),
				DB: bindings.d1({
					name: profile.d1Name,
					id: profile.d1Id,
				}),
				KV: bindings.kv({
					id: profile.kvId,
				}),
				USER_STATE: bindings.durableObject({
					worker: profile.workerName,
					exportName: "UserState",
				}),
				ORDER_IMPORTS_QUEUE: bindings.queue({
					name: profile.orderImportsQueue,
				}),
				EVENTS_QUEUE: bindings.queue({
					name: profile.eventsQueue,
				}),
				SALES_REPORT_WORKFLOW: bindings.workflow({
					name: profile.workflowName,
					worker: profile.workerName,
					exportName: "GenerateSalesReportWorkflow",
				}),
			},
		},
	};
});
