import { describe, expect, it } from "vitest";
import ordersTableHtml from "../dist/widgets/orders-table.html?raw";
import salesChartHtml from "../dist/widgets/sales-chart.html?raw";
import orderFormHtml from "../dist/widgets/order-form.html?raw";
import taskStatusHtml from "../dist/widgets/task-status.html?raw";
import ordersTableSource from "../widgets/orders-table/OrdersTableApp.tsx?raw";
import salesChartSource from "../widgets/sales-chart/SalesChartApp.tsx?raw";
import orderFormSource from "../widgets/order-form/OrderFormApp.tsx?raw";
import taskStatusSource from "../widgets/task-status/TaskStatusApp.tsx?raw";

describe("Step 09 MCP App widget bundles & XSS safety", () => {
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
});
