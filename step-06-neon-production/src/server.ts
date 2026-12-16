import { McpServer } from "@modelcontextprotocol/server";
import type { ServerNotifier, ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, withNeonExecutor } from "./db";
import {
  BusinessQuestionSchema,
  CompareQuestionSchema,
  CreateOrderInputSchema,
  GetSalesSummaryInputSchema,
  ListOrdersInputSchema,
  SalesInputError,
  runBusinessQuestion,
  runCompareDesigns,
  runCreateOrder,
  runDescribeSchema,
  runGetSalesSummary,
  runListOrders,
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

function jsonToolResult<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
  };
}

// The factory. The handler calls it for every request, so each request gets its
// own server. Tools access bindings via `env` from cloudflare:workers.
// Never move the McpServer outside this function.
export function createServer(
  _getNotifier: () => ServerNotifier | undefined,
  options?: CreateServerOptions,
): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-06", version: "0.1.0" },
    { capabilities: {} },
  );

  const runSchema = () =>
    options?.queryExecutor
      ? runDescribeSchema(options.queryExecutor)
      : withNeonExecutor(env, runDescribeSchema);

  const runForOrg = <T>(
    orgId: string,
    fn: (execute: SqlQueryExecutor) => Promise<T>,
  ): Promise<T> =>
    options?.queryExecutor
      ? fn(options.queryExecutor)
      : forTenant(env, orgId, fn);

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
        const schema = await runSchema();
        return jsonToolResult(schema);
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
        const result = await runForOrg(tenant.organizationId, (execute) =>
          runBusinessQuestion(execute, tenant.organizationId, question),
        );
        return jsonToolResult(result);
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
        const comparison = await runForOrg(tenant.organizationId, (execute) =>
          runCompareDesigns(execute, tenant.organizationId, question),
        );
        return jsonToolResult(comparison);
      } catch {
        return safeDatabaseError();
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List orders for the signed-in user's organization with optional date-range, customer, and product filters and cursor pagination.",
      inputSchema: ListOrdersInputSchema,
      outputSchema: z.object({
        orgId: z.string(),
        orders: z.array(z.record(z.string(), z.unknown())),
        pageSize: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }

      try {
        const page = await runForOrg(tenant.organizationId, (execute) =>
          runListOrders(execute, tenant.organizationId, input),
        );
        return jsonToolResult(page);
      } catch (error) {
        if (error instanceof SalesInputError) {
          return errorResult(error.message);
        }
        return safeDatabaseError();
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Summarize organization sales totals grouped by month, product, or customer, with optional date-range filtering.",
      inputSchema: GetSalesSummaryInputSchema,
      outputSchema: z.object({
        orgId: z.string(),
        groupBy: z.enum(["month", "product", "customer"]),
        dateFrom: z.string().nullable(),
        dateTo: z.string().nullable(),
        totals: z.object({
          orderCount: z.number().int(),
          unitsSold: z.number().int(),
          totalRevenue: z.string(),
        }),
        groupCount: z.number().int(),
        groups: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }

      try {
        const summary = await runForOrg(tenant.organizationId, (execute) =>
          runGetSalesSummary(execute, tenant.organizationId, input),
        );
        return jsonToolResult(summary);
      } catch (error) {
        if (error instanceof SalesInputError) {
          return errorResult(error.message);
        }
        return safeDatabaseError();
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create order",
      description:
        "Create a new order and its line items in a single database transaction for the signed-in user's organization, snapshotting current product prices into order_items.unit_price.",
      inputSchema: CreateOrderInputSchema,
      outputSchema: z.object({
        orgId: z.string(),
        orderId: z.string(),
        customerId: z.string(),
        orderDate: z.string(),
        lineCount: z.number().int(),
        totalUnits: z.number().int(),
        totalAmount: z.string(),
        items: z.array(
          z.object({
            lineNo: z.number().int(),
            productId: z.string(),
            productName: z.string(),
            quantity: z.number().int(),
            unitPrice: z.string(),
            lineTotal: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      const tenant = await requireTenantContext(extra);
      if (!tenant) {
        return errorResult("Unauthorized: valid organization membership is required.");
      }

      try {
        const created = await runForOrg(tenant.organizationId, (execute) =>
          runCreateOrder(execute, tenant.organizationId, input),
        );
        return jsonToolResult(created);
      } catch (error) {
        if (error instanceof SalesInputError) {
          return errorResult(error.message);
        }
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
