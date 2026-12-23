import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import ordersTableHtml from "../dist/widgets/orders-table.html?raw";
import salesChartHtml from "../dist/widgets/sales-chart.html?raw";
import orderFormHtml from "../dist/widgets/order-form.html?raw";
import taskStatusHtml from "../dist/widgets/task-status.html?raw";

export const WIDGET_URIS = {
  ORDERS_TABLE: "ui://widgets/orders-table.html",
  SALES_CHART: "ui://widgets/sales-chart.html",
  ORDER_FORM: "ui://widgets/order-form.html",
  TASK_STATUS: "ui://widgets/task-status.html",
} as const;

const STRICT_CSP = {
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  baseUriDomains: [] as string[],
};

export function registerWidgetResources(server: McpServer): void {
  const entries = [
    {
      name: "Orders Table Widget",
      uri: WIDGET_URIS.ORDERS_TABLE,
      description: "Interactive paginated orders table rendered for list_orders.",
      html: ordersTableHtml,
    },
    {
      name: "Sales Chart Widget",
      uri: WIDGET_URIS.SALES_CHART,
      description: "Interactive revenue breakdown chart rendered for get_sales_summary.",
      html: salesChartHtml,
    },
    {
      name: "Order Form Widget",
      uri: WIDGET_URIS.ORDER_FORM,
      description: "Interactive order entry form rendered for open_order_form that submits create_order.",
      html: orderFormHtml,
    },
    {
      name: "Task Status Widget",
      uri: WIDGET_URIS.TASK_STATUS,
      description: "Live task progress and the finished sales report for generate_sales_report.",
      html: taskStatusHtml,
    },
  ];

  for (const entry of entries) {
    registerAppResource(
      server,
      entry.name,
      entry.uri,
      {
        description: entry.description,
        mimeType: RESOURCE_MIME_TYPE,
        _meta: {
          ui: {
            prefersBorder: false,
            csp: STRICT_CSP,
          },
        },
      },
      async () => ({
        contents: [
          {
            uri: entry.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: entry.html,
          },
        ],
      }),
    );
  }
}
