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
  sub = "step-07-regression-user",
  orgId = "step-07-regression-org",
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
      ["step-07-regression-org", [{ month: "2026-01", order_count: 1, revenue: "315.00" }]],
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

  it("exposes the sales, company, and member tools, with no KV notes tools", async () => {
    const { client } = await connect();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "add_policy_document",
        "add_to_draft",
        "answer_business_question",
        "approve_report",
        "bulk_import_orders",
        "clear_draft",
        "compare_designs",
        "create_order",
        "describe_schema",
        "find_products",
        "generate_sales_report",
        "get_company_settings",
        "get_import_status",
        "get_report_status",
        "get_sales_summary",
        "invite_member",
        "list_company_members",
        "list_event_subscriptions",
        "list_my_companies",
        "list_orders",
        "list_recent_events",
        "open_order_form",
        "poll_events",
        "remove_member",
        "search_sales_policy",
        "start_sales_report",
        "submit_draft",
        "subscribe_to_events",
        "unsubscribe_from_events",
        "update_company_playbook",
        "update_company_settings",
        "view_draft",
      ]);
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect((byName.get("list_orders")?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
        "ui://widgets/orders-table.html",
      );
      expect((byName.get("get_sales_summary")?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
        "ui://widgets/sales-chart.html",
      );
      expect((byName.get("open_order_form")?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
        "ui://widgets/order-form.html",
      );

      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual([
        "events://recent",
        "ui://widgets/order-form.html",
        "ui://widgets/orders-table.html",
        "ui://widgets/sales-chart.html",
        "ui://widgets/task-status.html",
      ]);
      for (const res of resources) {
        if (res.uri.startsWith("ui://")) {
          expect(res.mimeType).toBe("text/html;profile=mcp-app");
        } else {
          expect(res.mimeType).toBe("application/json");
        }
      }

      // Prompts are intentionally omitted in Step 17 (kept to Step 3 per AGENTS.md)
      const caps = client.getServerCapabilities();
      expect(caps?.prompts).toBeUndefined();
      let promptsListEmptyOrUnsupported = false;
      try {
        const { prompts } = await client.listPrompts();
        promptsListEmptyOrUnsupported = prompts.length === 0;
      } catch {
        promptsListEmptyOrUnsupported = true;
      }
      expect(promptsListEmptyOrUnsupported).toBe(true);
      const ordersResource = await client.readResource({ uri: "ui://widgets/orders-table.html" });
      expect((ordersResource.contents[0] as { text?: string })?.text).toContain("<!doctype html>");
      const writeTools = new Set([
        "add_policy_document",
        "add_to_draft",
        "approve_report",
        "bulk_import_orders",
        "clear_draft",
        "create_order",
        "generate_sales_report",
        "invite_member",
        "poll_events",
        "remove_member",
        "start_sales_report",
        "submit_draft",
        "subscribe_to_events",
        "unsubscribe_from_events",
        "update_company_playbook",
        "update_company_settings",
      ]);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(!writeTools.has(tool.name));
        expect(tool.annotations?.destructiveHint).toBe(tool.name === "remove_member");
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
    ).bind("step-07-other-org", "Other Org", "step-07-other-org", now).run();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind("step-07-other-user", "Other User", "step-07-other@example.test", 1, now, now).run();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)',
    ).bind("step-07-other-member", "step-07-other-org", "step-07-other-user", "member", now).run();

    const executor = createStubExecutor(
      new Map([
        ["step-07-regression-org", [{ month: "2026-01", revenue: "315.00" }]],
        ["step-07-other-org", [{ month: "2026-02", revenue: "999.00" }]],
      ]),
    );

    const tokenA = await getTestAccessToken("step-07-regression-user", "step-07-regression-org");
    const tokenB = await getTestAccessToken("step-07-other-user", "step-07-other-org");

    const connA = await connect(tokenA, executor);
    const connB = await connect(tokenB, executor);
    try {
      // Even if a client tries passing an unexpected org_id argument, the server ignores it
      // and uses only the verified token's organizationId.
      const resA = await connA.callTool("answer_business_question", {
        question: "monthly_revenue",
        org_id: "step-07-other-org",
      });
      const resB = await connB.callTool("answer_business_question", {
        question: "monthly_revenue",
      });

      expect((resA.structuredContent as { orgId: string; rows: Array<{ revenue: string }> }).orgId).toBe(
        "step-07-regression-org",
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
        "step-07-other-org",
      );
      expect((resB.structuredContent as { rows: Array<{ revenue: string }> }).rows[0]?.revenue).toBe("999.00");

      const cmpA = await connA.callTool("compare_designs", { question: "customer_cities" });
      expect((cmpA.structuredContent as { orgId: string }).orgId).toBe("step-07-regression-org");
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
    const tokenMember = await getTestAccessToken("step-07-other-user", "step-07-other-org");
    const { client, callTool } = await connect(tokenMember);
    try {
      const res = await callTool("list_company_members", {});
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain("Forbidden");
    } finally {
      await client.close();
    }
  });

  it("list_orders supports filters, keyset cursor pagination, and tenant isolation", async () => {
    const seenQueries: Array<{ sql: string; params: unknown[] }> = [];
    const page1Rows = [
      { order_id: "ORD-003", order_date: "2026-03-01", customer_id: "c1", customer_name: "Ayesha", customer_city: "Lahore", line_count: 1, total_units: 2, total_amount: "200.00" },
      { order_id: "ORD-002", order_date: "2026-02-15", customer_id: "c1", customer_name: "Ayesha", customer_city: "Lahore", line_count: 1, total_units: 1, total_amount: "100.00" },
      { order_id: "ORD-001", order_date: "2026-01-10", customer_id: "c2", customer_name: "Bilal", customer_city: "Karachi", line_count: 1, total_units: 1, total_amount: "50.00" },
    ];
    const page2Rows = [page1Rows[2]];

    const executor: SqlQueryExecutor = async (sql, params = []) => {
      seenQueries.push({ sql, params });
      return seenQueries.length === 1 ? page1Rows : page2Rows;
    };

    const { client, callTool } = await connect(undefined, executor);
    try {
      const p1 = await callTool("list_orders", {
        dateFrom: "2026-01-01",
        dateTo: "2026-12-31",
        customer: "Ayesha",
        product: "Scanner",
        limit: 2,
        org_id: "step-07-other-org",
      });
      expect(p1.isError).not.toBe(true);
      const s1 = p1.structuredContent as {
        orgId: string;
        pageSize: number;
        hasMore: boolean;
        nextCursor: string | null;
        orders: Array<{ order_id: string }>;
      };
      expect(s1.orgId).toBe("step-07-regression-org");
      expect(s1.pageSize).toBe(2);
      expect(s1.hasMore).toBe(true);
      expect(typeof s1.nextCursor).toBe("string");
      expect(s1.orders.map((o) => o.order_id)).toEqual(["ORD-003", "ORD-002"]);
      expect(JSON.parse((p1.content[0] as { text: string }).text)).toEqual(s1);
      expect(seenQueries[0].params[0]).toBe("step-07-regression-org");

      const p2 = await callTool("list_orders", { limit: 2, cursor: s1.nextCursor });
      expect(p2.isError).not.toBe(true);
      const s2 = p2.structuredContent as {
        pageSize: number;
        hasMore: boolean;
        nextCursor: string | null;
        orders: Array<{ order_id: string }>;
      };
      expect(s2.pageSize).toBe(1);
      expect(s2.hasMore).toBe(false);
      expect(s2.nextCursor).toBeNull();
      expect(s2.orders.map((o) => o.order_id)).toEqual(["ORD-001"]);
      expect(seenQueries[1].sql).toContain("o.order_date <");
      expect(seenQueries[1].params).toContain("2026-02-15");
      expect(seenQueries[1].params).toContain("ORD-002");

      const badRange = await callTool("list_orders", { dateFrom: "2026-05-01", dateTo: "2026-01-01" });
      expect(badRange.isError).toBe(true);
      expect((badRange.content[0] as { text: string }).text).toContain("dateFrom must be on or before dateTo");

      const badCursor = await callTool("list_orders", { cursor: "not-valid-cursor" });
      expect(badCursor.isError).toBe(true);
      expect((badCursor.content[0] as { text: string }).text).toContain("Invalid pagination cursor");
    } finally {
      await client.close();
    }
  });

  it("get_sales_summary aggregates by month, product, or customer and enforces tenant isolation", async () => {
    const seenParams: unknown[][] = [];
    const executor: SqlQueryExecutor = async (sql, params = []) => {
      seenParams.push(params);
      if (sql.includes("COUNT(DISTINCT o.order_id)::int AS order_count") && !sql.includes("GROUP BY")) {
        return [{ order_count: 19, units_sold: 159, total_revenue: "6135.00" }];
      }
      if (sql.includes("AS period")) {
        return [{ period: "2026-01", order_count: 2, units_sold: 10, revenue: "315.00" }];
      }
      if (sql.includes("p.name AS product_name")) {
        return [{ product_id: "p1", product_name: "Steel Shelf", category_name: "Storage", order_count: 5, units_sold: 20, revenue: "2000.00" }];
      }
      return [{ customer_id: "c1", customer_name: "Ayesha", city: "Lahore", order_count: 4, units_sold: 15, revenue: "1500.00" }];
    };

    const { client, callTool } = await connect(undefined, executor);
    try {
      for (const groupBy of ["month", "product", "customer"] as const) {
        const res = await callTool("get_sales_summary", {
          groupBy,
          dateFrom: "2026-01-01",
          dateTo: "2026-12-31",
          limit: 5,
        });
        expect(res.isError).not.toBe(true);
        const structured = res.structuredContent as {
          orgId: string;
          groupBy: string;
          totals: { orderCount: number; unitsSold: number; totalRevenue: string };
          groupCount: number;
          groups: unknown[];
        };
        expect(structured.orgId).toBe("step-07-regression-org");
        expect(structured.groupBy).toBe(groupBy);
        expect(structured.totals).toEqual({
          orderCount: 19,
          unitsSold: 159,
          totalRevenue: "6135.00",
        });
        expect(structured.groupCount).toBe(1);
        expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual(structured);
      }
      for (const params of seenParams) {
        expect(params[0]).toBe("step-07-regression-org");
      }

      const invalidGroup = await callTool("get_sales_summary", { groupBy: "invalid" });
      expect(invalidGroup.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("create_order snapshots catalog prices, validates strictly, and keeps customer/product lookup tenant-scoped", async () => {
    const insertedSql: Array<{ sql: string; params: unknown[] }> = [];
    const executor: SqlQueryExecutor = async (sql, params = []) => {
      insertedSql.push({ sql, params });
      if (sql.includes("FROM public.customers")) {
        return params[0] === "step-07-regression-org" && params[1] === "cust-1"
          ? [{ customer_id: "cust-1", name: "Ayesha" }]
          : [];
      }
      if (sql.includes("FROM public.products")) {
        if (params[0] !== "step-07-regression-org") return [];
        const requested = new Set(params[1] as string[]);
        const catalog = [
          { product_id: "prod-1", name: "Steel Shelf", catalog_price: "120.50" },
          { product_id: "prod-2", name: "Scanner", catalog_price: "45.00" },
        ];
        return catalog.filter((p) => requested.has(p.product_id));
      }
      return [];
    };

    const { client, callTool } = await connect(undefined, executor);
    try {
      const created = await callTool("create_order", {
        customerId: "cust-1",
        orderDate: "2026-04-01",
        items: [
          { productId: "prod-1", quantity: 2 },
          { productId: "prod-2", quantity: 3 },
        ],
      });
      expect(created.isError).not.toBe(true);
      const s = created.structuredContent as {
        orgId: string;
        customerId: string;
        orderDate: string;
        lineCount: number;
        totalUnits: number;
        totalAmount: string;
        items: Array<{ productId: string; unitPrice: string; lineTotal: string }>;
      };
      expect(s.orgId).toBe("step-07-regression-org");
      expect(s.customerId).toBe("cust-1");
      expect(s.orderDate).toBe("2026-04-01");
      expect(s.lineCount).toBe(2);
      expect(s.totalUnits).toBe(5);
      expect(s.totalAmount).toBe("376.00");
      expect(s.items[0].unitPrice).toBe("120.50");
      expect(s.items[1].unitPrice).toBe("45.00");
      expect(JSON.parse((created.content[0] as { text: string }).text)).toEqual(s);

      // Strict Zod rejection of unknown fields, bad quantities, and empty items
      const unknownField = await callTool("create_order", {
        customerId: "cust-1",
        org_id: "step-07-other-org",
        items: [{ productId: "prod-1", quantity: 1 }],
      });
      expect(unknownField.isError).toBe(true);

      const badQty = await callTool("create_order", {
        customerId: "cust-1",
        items: [{ productId: "prod-1", quantity: 0 }],
      });
      expect(badQty.isError).toBe(true);

      const dupProd = await callTool("create_order", {
        customerId: "cust-1",
        items: [
          { productId: "prod-1", quantity: 1 },
          { productId: "prod-1", quantity: 2 },
        ],
      });
      expect(dupProd.isError).toBe(true);
      expect((dupProd.content[0] as { text: string }).text).toContain("Duplicate productId");

      // Missing or cross-tenant customer/product returns identical not-found errors
      const missingCustomer = await callTool("create_order", {
        customerId: "foreign-cust",
        items: [{ productId: "prod-1", quantity: 1 }],
      });
      expect(missingCustomer.isError).toBe(true);
      expect((missingCustomer.content[0] as { text: string }).text).toBe("Customer not found.");

      const missingProduct = await callTool("create_order", {
        customerId: "cust-1",
        items: [{ productId: "foreign-prod", quantity: 1 }],
      });
      expect(missingProduct.isError).toBe(true);
      expect((missingProduct.content[0] as { text: string }).text).toBe("One or more products were not found.");
    } finally {
      await client.close();
    }
  });

  it("create_order rolls back the entire forTenant transaction when an item insert fails", async () => {
    const { forTenant } = await import("../src/db");
    const { runCreateOrder } = await import("../src/sales-queries");
    const ops: string[] = [];
    let itemInsertCount = 0;

    const fakeFactory = () =>
      ({
        connect: async () => {},
        query: async (sql: string) => {
          ops.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
          if (sql.includes("FROM public.customers")) {
            return { rows: [{ customer_id: "cust-1", name: "Ayesha" }] };
          }
          if (sql.includes("FROM public.products")) {
            return {
              rows: [
                { product_id: "prod-1", name: "Shelf", catalog_price: "10.00" },
                { product_id: "prod-2", name: "Scanner", catalog_price: "20.00" },
              ],
            };
          }
          if (sql.includes("INSERT INTO public.order_items")) {
            itemInsertCount += 1;
            if (itemInsertCount === 2) {
              throw new Error("constraint failure on second item");
            }
          }
          return { rows: [] };
        },
        end: async () => {},
      }) as unknown as import("pg").Client;

    await expect(
      forTenant(
        { HYPERDRIVE: { connectionString: "postgresql://mcp_connector:pw@hd.example/neondb" } as unknown as Hyperdrive },
        { orgId: "step-07-regression-org", tier: "shared", databaseBinding: "HYPERDRIVE" },
        (execute) =>
          runCreateOrder(execute, "step-07-regression-org", {
            customerId: "cust-1",
            items: [
              { productId: "prod-1", quantity: 1 },
              { productId: "prod-2", quantity: 1 },
            ],
          }),
        fakeFactory,
      ),
    ).rejects.toThrow("constraint failure on second item");

    expect(ops).toContain("BEGIN");
    expect(ops).toContain("ROLLBACK");
    expect(ops).not.toContain("COMMIT");
  });

  it("static query inspection catches missing org_id filters that RLS alone would mask", async () => {
    const { BUSINESS_QUESTION_SQL } = await import("../src/sales-queries");
    const hasOrgFilter = (sql: string) => /\borg_id\s*=\s*\$\d+/i.test(sql);

    for (const [name, sql] of Object.entries(BUSINESS_QUESTION_SQL)) {
      expect(hasOrgFilter(sql), `${name} must include org_id = $1`).toBe(true);
    }

    const plantedBugMissingOrgId = "SELECT order_id, customer_id FROM public.orders ORDER BY order_date DESC";
    expect(hasOrgFilter(plantedBugMissingOrgId)).toBe(false);
  });
});
