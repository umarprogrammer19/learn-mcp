import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import ordersTableHtml from "../dist/widgets/orders-table.html?raw";
import salesChartHtml from "../dist/widgets/sales-chart.html?raw";
import orderFormHtml from "../dist/widgets/order-form.html?raw";
import taskStatusHtml from "../dist/widgets/task-status.html?raw";
import ordersTableSource from "../widgets/orders-table/OrdersTableApp.tsx?raw";
import salesChartSource from "../widgets/sales-chart/SalesChartApp.tsx?raw";
import orderFormSource from "../widgets/order-form/OrderFormApp.tsx?raw";
import taskStatusSource from "../widgets/task-status/TaskStatusApp.tsx?raw";
import { OrdersTableApp, OrdersTableView } from "../widgets/orders-table/OrdersTableApp";
import { SalesChartApp, SalesChartView } from "../widgets/sales-chart/SalesChartApp";
import { OrderFormApp, OrderFormView } from "../widgets/order-form/OrderFormApp";
import { TaskStatusApp, TaskStatusView } from "../widgets/task-status/TaskStatusApp";
import { FakeElement, createFakeEvent, installDomShim } from "./helpers/dom-shim";

const mockCallServerTool = vi.fn();
const mockSendMessage = vi.fn();
const mockUpdateModelContext = vi.fn();

const mockApp = {
  callServerTool: mockCallServerTool,
  sendMessage: mockSendMessage,
  updateModelContext: mockUpdateModelContext,
  getHostContext: () => ({ safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }),
  ontoolresult: undefined as ((params: unknown) => void) | undefined,
  onhostcontextchanged: undefined as ((ctx: unknown) => void) | undefined,
};

vi.mock("@modelcontextprotocol/ext-apps/react", () => ({
  useApp: (opts?: { onAppCreated?: (app: typeof mockApp) => void }) => {
    opts?.onAppCreated?.(mockApp);
    return { app: mockApp, isConnected: true, error: null };
  },
  useHostStyleVariables: () => {},
  useDocumentTheme: () => "light",
}));

async function mountWidget(element: ReactElement) {
  const dom = installDomShim();
  const container = new FakeElement("div");
  dom.bodyEl.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    },
  };
}

describe("Step 09 & 17 MCP App widget bundles, rendering, host interactions & safety", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockApp.ontoolresult = undefined;
  });

  it("bundles all four widgets as self-contained HTML with no external CDN script tags", () => {
    for (const html of [ordersTableHtml, salesChartHtml, orderFormHtml, taskStatusHtml]) {
      expect(html.toLowerCase()).toContain("<!doctype html>");
      expect(html).toContain("<script");
      expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
    }
  });

  it("never uses innerHTML or dangerouslySetInnerHTML in widget source code", () => {
    for (const src of [ordersTableSource, salesChartSource, orderFormSource, taskStatusSource]) {
      expect(src).not.toMatch(/\binnerHTML\b/);
      expect(src).not.toMatch(/\bdangerouslySetInnerHTML\b/);
    }
  });

  it("renders OrdersTableApp, escapes adversarial text, handles empty/error states, and calls list_orders on pagination", async () => {
    mockCallServerTool.mockResolvedValue({
      structuredContent: {
        orgId: "org-1",
        orders: [],
        pageSize: 10,
        hasMore: false,
        nextCursor: null,
      },
    });

    const { container, unmount } = await mountWidget(
      createElement(OrdersTableApp, {
        initialData: {
          orgId: "org-1",
          orders: [
            {
              order_id: "ORD-1",
              order_date: "2026-12-23",
              customer_id: "CUST-1",
              customer_name: "<img src=x onerror=alert(1)>",
              city: "Lahore",
              line_count: 1,
              total_units: 2,
              total_amount: "240.00",
            },
          ],
          pageSize: 10,
          hasMore: true,
          nextCursor: "cursor-2",
        },
      }),
    );

    try {
      expect(container.textContent).toContain("ORD-1");
      expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
      expect(container.findAll((el) => el.tagName === "IMG")).toHaveLength(0);

      const nextBtn = container
        .findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Next page"))[0];
      expect(nextBtn).toBeDefined();
      await act(async () => {
        nextBtn!.dispatchEvent(createFakeEvent("click", nextBtn!));
      });
      expect(mockCallServerTool).toHaveBeenCalledWith({
        name: "list_orders",
        arguments: { cursor: "cursor-2" },
      });
    } finally {
      await unmount();
    }

    const emptyMount = await mountWidget(
      createElement(OrdersTableView, {
        data: { orgId: "org-1", orders: [], pageSize: 10, hasMore: false, nextCursor: null },
        loading: false,
        busy: false,
        error: "Pagination failed",
        onPaginate: () => {},
      }),
    );
    try {
      expect(emptyMount.container.textContent).toContain("Pagination failed");
      expect(emptyMount.container.textContent).toContain("No orders");
    } finally {
      await emptyMount.unmount();
    }
  });

  it("renders SalesChartApp, handles empty/error states, and calls get_sales_summary on groupBy switch", async () => {
    mockCallServerTool.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "Summary rate limited" }],
    });

    const { container, unmount } = await mountWidget(
      createElement(SalesChartApp, {
        initialData: {
          orgId: "org-1",
          groupBy: "month",
          totals: { orderCount: 3, unitsSold: 5, totalRevenue: "500.00" },
          groups: [{ period: "2026-12", order_count: 3, units_sold: 5, revenue: "500.00" }],
          groupCount: 1,
        },
      }),
    );

    try {
      expect(container.textContent).toContain("2026-12");
      const productBtn = container
        .findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "Product")[0];
      expect(productBtn).toBeDefined();
      await act(async () => {
        productBtn!.dispatchEvent(createFakeEvent("click", productBtn!));
      });
      expect(mockCallServerTool).toHaveBeenCalledWith({
        name: "get_sales_summary",
        arguments: { groupBy: "product" },
      });
      expect(container.textContent).toContain("Summary rate limited");
    } finally {
      await unmount();
    }

    const emptyChart = await mountWidget(
      createElement(SalesChartView, {
        data: {
          orgId: "org-1",
          groupBy: "product",
          totals: { orderCount: 0, unitsSold: 0, totalRevenue: "0.00" },
          groups: [],
          groupCount: 0,
        },
        loading: false,
        busy: false,
        error: null,
        onChangeGroupBy: () => {},
      }),
    );
    try {
      expect(emptyChart.container.textContent).toContain("No sales");
    } finally {
      await emptyChart.unmount();
    }
  });

  it("renders OrderFormApp, handles empty/error states, and submits create_order via host bridge", async () => {
    mockCallServerTool.mockResolvedValue({
      structuredContent: {
        orderId: "ORD-NEW-1",
        customerId: "CUST-1",
        orderDate: "2026-12-23",
        lineCount: 1,
        totalUnits: 1,
        totalAmount: "120.00",
      },
    });

    const { container, unmount } = await mountWidget(
      createElement(OrderFormApp, {
        initialData: {
          orgId: "org-1",
          customers: [{ customer_id: "CUST-1", name: "<script>alert(1)</script>" }],
          products: [{ product_id: "PROD-1", name: "Cold Sensor", catalog_price: "120.00" }],
        },
      }),
    );

    try {
      expect(container.textContent).toContain("<script>alert(1)</script>");
      expect(container.findAll((el) => el.tagName === "SCRIPT")).toHaveLength(0);

      const form = container.findAll((el) => el.tagName === "FORM")[0];
      expect(form).toBeDefined();
      await act(async () => {
        form!.dispatchEvent(createFakeEvent("submit", form!));
      });
      expect(mockCallServerTool).toHaveBeenCalledWith({
        name: "create_order",
        arguments: expect.objectContaining({
          customerId: "CUST-1",
          items: [{ productId: "PROD-1", quantity: 1 }],
        }),
      });
      expect(container.textContent).toContain("ORD-NEW-1");
    } finally {
      await unmount();
    }

    const emptyForm = await mountWidget(
      createElement(OrderFormView, {
        catalog: { orgId: "org-1", customers: [], products: [] },
        loading: false,
        busy: false,
        error: "Catalog unavailable",
        onSubmitOrder: async () => null,
      }),
    );
    try {
      expect(emptyForm.container.textContent).toContain("Catalog unavailable");
    } finally {
      await emptyForm.unmount();
    }
  });

  it("renders TaskStatusView cancelled, failed, refusal, input_required, and adversarial states", async () => {
    for (const scenario of [
      {
        label: "cancelled",
        payload: {
          runId: "run-cancel",
          taskStatus: "cancelled" as const,
          status: "cancelled",
          currentStep: "cancelled",
        },
        expectedText: "Cancelled",
      },
      {
        label: "failed",
        payload: {
          runId: "run-fail",
          taskStatus: "failed" as const,
          status: "failed",
          errorMessage: "<script>boom</script>",
        },
        expectedText: "<script>boom</script>",
      },
      {
        label: "refused",
        payload: {
          runId: "run-refuse",
          taskStatus: "failed" as const,
          status: "refused",
          refusalReason: "Member demoted before publish",
        },
        expectedText: "Member demoted before publish",
      },
      {
        label: "input_required",
        payload: {
          runId: "run-confirm",
          taskStatus: "input_required" as const,
          status: "awaiting_confirmation",
          monthsCovered: 24,
          requiresConfirmation: true,
        },
        expectedText: "Needs confirmation",
      },
    ]) {
      const mounted = await mountWidget(
        createElement(TaskStatusView, {
          data: scenario.payload,
          loading: false,
          busy: false,
          error: null,
          onRefresh: () => {},
        }),
      );
      try {
        expect(mounted.container.textContent, scenario.label).toContain(scenario.expectedText);
        expect(mounted.container.findAll((el) => el.tagName === "SCRIPT")).toHaveLength(0);
      } finally {
        await mounted.unmount();
      }
    }

    // Host interaction: Refresh button calls get_report_status via TaskStatusApp
    mockCallServerTool.mockResolvedValue({
      structuredContent: { runId: "run-live-1", status: "published", taskStatus: "completed" },
    });
    const liveTask = await mountWidget(
      createElement(TaskStatusApp, {
        initialData: { runId: "run-live-1", status: "awaiting_approval", taskStatus: "working" },
      }),
    );
    try {
      const refreshBtn = liveTask.container
        .findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Refresh"))[0];
      expect(refreshBtn).toBeDefined();
      await act(async () => {
        refreshBtn!.dispatchEvent(createFakeEvent("click", refreshBtn!));
      });
      expect(mockCallServerTool).toHaveBeenCalledWith({
        name: "get_report_status",
        arguments: { runId: "run-live-1" },
      });
    } finally {
      await liveTask.unmount();
    }
  });
});
