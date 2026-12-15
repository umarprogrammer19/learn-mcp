import { McpServer } from "@modelcontextprotocol/server";
import type { ServerNotifier, ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createNeonQueryExecutor } from "./db";
import {
  BusinessQuestionSchema,
  CompareQuestionSchema,
  runBusinessQuestion,
  runCompareDesigns,
  runDescribeSchema,
  type SqlQueryExecutor,
} from "./sales-queries";
import {
  listOrganizationMembers,
  resolveVerifiedTenantContext,
  type VerifiedTenantContext,
} from "./tenant";

export interface CreateServerOptions {
  queryExecutor?: SqlQueryExecutor;
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function safeDatabaseError() {
  return errorResult("Database query failed. Please verify the Neon database configuration and try again.");
}

// The factory. The handler calls it for every request, so each request gets its
// own server. Tools access bindings via `env` from cloudflare:workers.
// Never move the McpServer outside this function.
export function createServer(
  _getNotifier: () => ServerNotifier | undefined,
  options?: CreateServerOptions,
): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "0.1.0" },
    { capabilities: {} },
  );

  const getExecutor = () => options?.queryExecutor ?? createNeonQueryExecutor(env);

  async function requireTenantContext(
    extra: ServerContext | undefined,
  ): Promise<VerifiedTenantContext | null> {
    return resolveVerifiedTenantContext(env, extra?.http?.authInfo);
  }

  // ============================================================
  // Read-only Neon sales & schema tools
  // ============================================================

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "Inspect the normalized 3NF sales tables (customers, categories, products, orders, order_items), including columns, primary keys, foreign keys, and constraints. Use this before answering questions about how the database is structured. Returns schema metadata only (no sample rows).",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }

      try {
        const schema = await runDescribeSchema(getExecutor());
        return {
          content: [
            {
              type: "text",
              text: `Described ${schema.columns.length} columns and ${schema.constraints.length} constraints across 5 normalized 3NF tables (customers, categories, products, orders, order_items).`,
            },
          ],
          structuredContent: schema,
        };
      } catch {
        return safeDatabaseError();
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer business question",
      description:
        "Answer one of ten predefined sales questions for the signed-in user's organization using fixed, parameterized SQL against the normalized Neon tables. Never accepts raw SQL.",
      inputSchema: z.object({
        question: BusinessQuestionSchema.describe(
          "Predefined business question to answer from your organization's normalized sales data.",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }

      try {
        const result = await runBusinessQuestion(
          getExecutor(),
          tenant.organizationId,
          question,
        );
        return {
          content: [
            {
              type: "text",
              text: `Answered "${question}" for organization (${result.rowCount} row(s)).`,
            },
          ],
          structuredContent: result,
        };
      } catch {
        return safeDatabaseError();
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs. normalized designs",
      description:
        "Compare staging.flat_sales against the normalized 3NF tables for your organization to show concrete anomalies (inconsistent customer cities, multi-product cells, or revenue/line comparisons).",
      inputSchema: z.object({
        question: CompareQuestionSchema.describe(
          "Comparison check to run across staging.flat_sales and the normalized 3NF tables.",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }

      try {
        const comparison = await runCompareDesigns(
          getExecutor(),
          tenant.organizationId,
          question,
        );
        return {
          content: [
            {
              type: "text",
              text: comparison.explanation,
            },
          ],
          structuredContent: comparison,
        };
      } catch {
        return safeDatabaseError();
      }
    },
  );

  // ============================================================
  // Organization admin tools (D1 auth)
  // ============================================================

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List members of your currently authenticated company (organization). Requires admin role in the organization.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }
      if (tenant.role !== "admin") {
        return errorResult("Forbidden: only organization admins can list company members.");
      }

      const members = await listOrganizationMembers(env, tenant.organizationId);
      return {
        content: [
          {
            type: "text",
            text: `${members.length} member(s) in your company.`,
          },
        ],
        structuredContent: { members },
      };
    },
  );

  return server;
}
