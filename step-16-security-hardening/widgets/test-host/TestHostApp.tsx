import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { OrdersTableView, type OrdersPayload } from "../orders-table/OrdersTableApp";
import { SalesChartView, type SalesSummaryPayload, type GroupByDimension } from "../sales-chart/SalesChartApp";
import { OrderFormView, type OrderFormCatalogPayload } from "../order-form/OrderFormApp";

const SAMPLE_ORDERS: OrdersPayload = {
  orgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
  orders: [
    { order_id: "ORD-1042", order_date: "2026-12-14", customer_id: "C-1", customer_name: "Ayesha Medical Supplies", city: "Lahore", line_count: 3, total_units: 14, total_amount: "1480.00" },
    { order_id: "ORD-1041", order_date: "2026-12-12", customer_id: "C-2", customer_name: "Crescent Pharmacy <img src=x onerror=alert(1)>", city: "Karachi", line_count: 2, total_units: 6, total_amount: "690.00" },
    { order_id: "ORD-1040", order_date: "2026-12-10", customer_id: "C-3", customer_name: "Capital Health Mart", city: "Islamabad", line_count: 1, total_units: 4, total_amount: "420.00" },
  ],
  pageSize: 3,
  hasMore: true,
  nextCursor: "cursor-page-2",
};

const SAMPLE_SALES: Record<GroupByDimension, SalesSummaryPayload> = {
  month: {
    orgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
    groupBy: "month",
    totals: { orderCount: 20, unitsSold: 94, totalRevenue: "6460.00" },
    groupCount: 3,
    groups: [
      { period: "2026-12", order_count: 9, units_sold: 41, revenue: "2940.00" },
      { period: "2026-11", order_count: 7, units_sold: 33, revenue: "2210.00" },
      { period: "2026-10", order_count: 4, units_sold: 20, revenue: "1310.00" },
    ],
  },
  product: {
    orgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
    groupBy: "product",
    totals: { orderCount: 20, unitsSold: 94, totalRevenue: "6460.00" },
    groupCount: 3,
    groups: [
      { product_id: "P-1", product_name: "Cold-Chain Thermometer", order_count: 10, units_sold: 38, revenue: "3120.00" },
      { product_id: "P-2", product_name: "Barcode Counter Scanner", order_count: 6, units_sold: 30, revenue: "2100.00" },
      { product_id: "P-3", product_name: "Smart Shelf Sensor", order_count: 4, units_sold: 26, revenue: "1240.00" },
    ],
  },
  customer: {
    orgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
    groupBy: "customer",
    totals: { orderCount: 20, unitsSold: 94, totalRevenue: "6460.00" },
    groupCount: 2,
    groups: [
      { customer_id: "C-1", customer_name: "Ayesha Medical Supplies", order_count: 12, units_sold: 56, revenue: "4120.00" },
      { customer_id: "C-2", customer_name: "Capital Health Mart", order_count: 8, units_sold: 38, revenue: "2340.00" },
    ],
  },
};

const SAMPLE_CATALOG: OrderFormCatalogPayload = {
  orgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
  customers: [
    { customer_id: "C-1", name: "Ayesha Medical Supplies", city: "Lahore" },
    { customer_id: "C-2", name: "Capital Health Mart", city: "Islamabad" },
  ],
  products: [
    { product_id: "P-1", name: "Cold-Chain Thermometer", catalog_price: "85.00" },
    { product_id: "P-2", name: "Barcode Counter Scanner", catalog_price: "140.00" },
  ],
};

function TestHostApp() {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [width, setWidth] = useState<420 | 720>(720);
  const [groupBy, setGroupBy] = useState<GroupByDimension>("month");

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const setDocTheme = (next: "light" | "dark") => {
    setTheme(next);
  };

  return (
    <div style={{ padding: 24, minHeight: "100vh", background: "var(--wk-bg)" }}>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", marginBottom: 20 }}>
        <strong>Step 09 Test Host</strong>
        <button type="button" className="wk-btn" onClick={() => setDocTheme(theme === "light" ? "dark" : "light")}>
          Theme: {theme}
        </button>
        <button type="button" className="wk-btn" onClick={() => setWidth(width === 720 ? 420 : 720)}>
          Width: {width}px
        </button>
      </div>

      <div style={{ width, maxWidth: "100%", display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 20 }}>
        <OrdersTableView data={SAMPLE_ORDERS} loading={false} busy={false} error={null} onPaginate={() => {}} />
        <SalesChartView
          data={SAMPLE_SALES[groupBy]}
          loading={false}
          busy={false}
          error={null}
          onChangeGroupBy={setGroupBy}
        />
        <OrderFormView
          catalog={SAMPLE_CATALOG}
          loading={false}
          busy={false}
          error={null}
          onSubmitOrder={async (p) => ({
            orderId: "ORD-1099",
            customerId: p.customerId,
            orderDate: p.orderDate,
            lineCount: p.items.length,
            totalUnits: p.items.reduce((s, i) => s + i.quantity, 0),
            totalAmount: "225.00",
          })}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TestHostApp />
  </StrictMode>,
);
