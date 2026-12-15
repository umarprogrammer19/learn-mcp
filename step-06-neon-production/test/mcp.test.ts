import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import worker, { createProtectedMcpHandler } from "../src/index";
import { getAuthBaseURL, getMcpResource, createAuth } from "../src/auth";
import { createServer } from "../src/server";
import type { SqlQueryExecutor } from "../src/sales-queries";
import { signTestAccessToken } from "./auth-helpers";

async function getTestAccessToken(
  sub = "step-05-regression-user",
  orgId = "step-05-regression-org",
): Promise<string> {
  return signTestAccessToken({ sub, orgId });
}

function createStubExecutor(rowsByOrg: Map<string, Record<string, unknown>[]>): SqlQueryExecutor {
  return async (sql: string, params: unknown[] = []) => {
    if (sql.includes("information_schema.columns")) {
      return [
        { table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO" },
        { table_name: "orders", column_name: "order_id", data_type: "text", is_nullable: "NO" },
      ];
    }
    if (sql.includes("information_schema.table_constraints")) {
      return [
        { table_name: "customers", constraint_name: "customers_pkey", constraint_type: "PRIMARY KEY" },
        { table_name: "orders", constraint_name: "orders_org_id_customer_id_fkey", constraint_type: "FOREIGN KEY" },
      ];
    }
    if (sql.includes("FROM staging.flat_sales")) {
      if (sql.includes("GROUP BY customer_email")) {
        return [{ customer_email: "ayesha@bazaar.pk", customer_name: "Ayesha Khan", distinct_cities: 2, cities: ["Karachi", "Lahore"] }];
      }
      if (sql.includes("product_name LIKE")) {
        return [{ row_id: 6, order_ref: "ORD-2026-005", product_name: "Steel Shelf, Barcode Scanner", category_name: "Storage, Hardware" }];
      }
      return [{ row_count: 20, total_revenue: "6135.00" }];
    }
    const orgId = String(params[0] ?? "");
    return rowsByOrg.get(orgId) ?? [];
  };
}

async function connect(
  token?: string,
  queryExecutor?: SqlQueryExecutor,
) {
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const executor = queryExecutor ?? createStubExecutor(
    new Map([
      ["step-05-regression-org", [{ month: "2026-01", order_count: 1, revenue: "315.00" }]],
    ]),
  );
  const testHandler = createMcpHandler(
    () => createServer(() => undefined, { queryExecutor: executor }),
    { route: "/mcp", legacy: "reject" },
  );
  const protectedHandler = createProtectedMcpHandler(
    createAuth(env),
    getAuthBaseURL(env),
    getMcpResource(env),
    (req, authInfo) => testHandler.fetch(req, { authInfo }),
  );

  const authToken = token ?? (await getTestAccessToken());
  const transport = new StreamableHTTPClientTransport(
    new URL("https://example.com/mcp"),
    {
      fetch: (input, init) => {
        const request = new Request(input, init);
        request.headers.set("Authorization", `Bearer ${authToken}`);
        return protectedHandler(request);
      },
    },
  );
  await client.connect(transport);
  return {
    client,
    callTool: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }),
  };
}

describe("Step 05 MCP server (read-only Neon sales tools)", () => {
  it("rejects unauthenticated requests to /mcp with 401 and discovery header", async () => {
    const response = await worker.fetch(
      new Request("https://example.com/mcp", { method: "POST" }),
      env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("exposes exactly the three sales tools plus list_company_members, with no KV notes tools", async () => {
    const { client } = await connect();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "answer_business_question",
        "compare_designs",
        "describe_schema",
        "list_company_members",
      ]);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }
    } finally {
      await client.close();
    }
  });

  it("describe_schema returns table columns and constraints", async () => {
    const { client, callTool } = await connect();
    try {
      const result = await callTool("describe_schema", {});
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as {
        columns: unknown[];
        constraints: unknown[];
      };
      expect(structured.columns.length).toBeGreaterThan(0);
      expect(structured.constraints.length).toBeGreaterThan(0);

      const textJson = JSON.parse((result.content[0] as { text: string }).text);
      expect(textJson).toEqual(structured);
    } finally {
      await client.close();
    }
  });

  it("answer_business_question rejects invalid/arbitrary SQL questions via Zod", async () => {
    const { client, callTool } = await connect();
    try {
      const result = await callTool("answer_business_question", {
        question: "SELECT * FROM public.users",
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("answer_business_question and compare_designs scope queries strictly by verified orgId", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)',
    ).bind("step-05-other-org", "Other Org", "step-05-other-org", now).run();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind("step-05-other-user", "Other User", "step-05-other@example.test", 1, now, now).run();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)',
    ).bind("step-05-other-member", "step-05-other-org", "step-05-other-user", "member", now).run();

    const executor = createStubExecutor(
      new Map([
        ["step-05-regression-org", [{ month: "2026-01", revenue: "315.00" }]],
        ["step-05-other-org", [{ month: "2026-02", revenue: "999.00" }]],
      ]),
    );

    const tokenA = await getTestAccessToken("step-05-regression-user", "step-05-regression-org");
    const tokenB = await getTestAccessToken("step-05-other-user", "step-05-other-org");

    const connA = await connect(tokenA, executor);
    const connB = await connect(tokenB, executor);
    try {
      // Even if a client tries passing an unexpected org_id argument, the server ignores it
      // and uses only the verified token's organizationId.
      const resA = await connA.callTool("answer_business_question", {
        question: "monthly_revenue",
        org_id: "step-05-other-org",
      });
      const resB = await connB.callTool("answer_business_question", {
        question: "monthly_revenue",
      });

      expect((resA.structuredContent as { orgId: string; rows: Array<{ revenue: string }> }).orgId).toBe(
        "step-05-regression-org",
      );
      expect((resA.structuredContent as { rows: Array<{ revenue: string }> }).rows[0]?.revenue).toBe("315.00");
      const resATextJson = JSON.parse((resA.content[0] as { text: string }).text) as {
        orgId: string;
        rowCount: number;
        rows: Array<{ month: string; revenue: string }>;
      };
      expect(resATextJson).toEqual(resA.structuredContent);
      expect(resATextJson.rows[0]?.month).toBe("2026-01");
      expect(resATextJson.rows[0]?.revenue).toBe("315.00");

      expect((resB.structuredContent as { orgId: string; rows: Array<{ revenue: string }> }).orgId).toBe(
        "step-05-other-org",
      );
      expect((resB.structuredContent as { rows: Array<{ revenue: string }> }).rows[0]?.revenue).toBe("999.00");

      const cmpA = await connA.callTool("compare_designs", { question: "customer_cities" });
      expect((cmpA.structuredContent as { orgId: string }).orgId).toBe("step-05-regression-org");
    } finally {
      await connA.client.close();
      await connB.client.close();
    }
  });

  it("handles database failures safely without exposing DATABASE_URL or secrets", async () => {
    const failingExecutor: SqlQueryExecutor = async () => {
      throw new Error("Connection failed to postgresql://user:top-secret-pw@ep-123.neon.tech/neondb");
    };
    const { client, callTool } = await connect(undefined, failingExecutor);
    try {
      for (const [name, args] of [
        ["describe_schema", {}],
        ["answer_business_question", { question: "monthly_revenue" }],
        ["compare_designs", { question: "customer_cities" }],
      ] as const) {
        const res = await callTool(name, args);
        expect(res.isError).toBe(true);
        const text = (res.content[0] as { text: string }).text;
        expect(text).not.toContain("top-secret-pw");
        expect(text).not.toContain("postgresql://");
      }
    } finally {
      await client.close();
    }
  });

  it("compare_designs revenue_and_line_counts returns full flatSummary and normalizedSummary in content[0].text", async () => {
    const executor: SqlQueryExecutor = async (sql) => {
      if (sql.includes("FROM staging.flat_sales")) {
        return [{ row_count: 20, total_revenue: "6135.00" }];
      }
      if (sql.includes("FROM public.order_items")) {
        return [{ line_count: 22, total_revenue: "6135.00" }];
      }
      return [];
    };
    const { client, callTool } = await connect(undefined, executor);
    try {
      const result = await callTool("compare_designs", { question: "revenue_and_line_counts" });
      expect(result.isError).not.toBe(true);
      const textJson = JSON.parse((result.content[0] as { text: string }).text) as {
        flatSummary: { row_count: number; total_revenue: string };
        normalizedSummary: { line_count: number; total_revenue: string };
      };
      expect(textJson).toEqual(result.structuredContent);
      expect(textJson.flatSummary).toEqual({ row_count: 20, total_revenue: "6135.00" });
      expect(textJson.normalizedSummary).toEqual({ line_count: 22, total_revenue: "6135.00" });
    } finally {
      await client.close();
    }
  });

  it("enforces admin-only role on list_company_members", async () => {
    const tokenMember = await getTestAccessToken("step-05-other-user", "step-05-other-org");
    const { client, callTool } = await connect(tokenMember);
    try {
      const res = await callTool("list_company_members", {});
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain("Forbidden");
    } finally {
      await client.close();
    }
  });
});
