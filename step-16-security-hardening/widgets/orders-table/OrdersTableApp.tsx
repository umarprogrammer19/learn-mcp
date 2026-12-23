import { useMemo, useState } from "react";
import { AlertBanner, Badge, EmptyState, LoadingRows, WidgetShell, formatMoney } from "../shared/ui";
import { useMcpWidget } from "../shared/useMcpWidget";

export interface OrderRow {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  city?: string;
  line_count: number;
  total_units: number;
  total_amount: string;
}

export interface OrdersPayload extends Record<string, unknown> {
  orgId: string;
  orders: OrderRow[];
  pageSize: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export function OrdersTableView({
  data,
  loading,
  busy,
  error,
  safeAreaInsets,
  onDismissError,
  onPaginate,
}: {
  data: OrdersPayload | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  safeAreaInsets?: { top?: number; right?: number; bottom?: number; left?: number };
  onDismissError?: () => void;
  onPaginate: (cursor: string | null) => void;
}) {
  const [search, setSearch] = useState("");
  const [cursorHistory, setCursorHistory] = useState<Array<string | null>>([]);
  const [currentCursor, setCurrentCursor] = useState<string | null>(null);

  const filteredOrders = useMemo(() => {
    const rows = data?.orders ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (o) =>
        o.order_id.toLowerCase().includes(q) ||
        o.customer_name.toLowerCase().includes(q) ||
        (o.city ?? "").toLowerCase().includes(q),
    );
  }, [data?.orders, search]);

  const pageTotal = useMemo(() => {
    return filteredOrders.reduce((sum, row) => sum + Number(row.total_amount || 0), 0);
  }, [filteredOrders]);

  const totalUnits = useMemo(() => {
    return filteredOrders.reduce((sum, row) => sum + Number(row.total_units || 0), 0);
  }, [filteredOrders]);

  const handleNext = () => {
    if (!data?.nextCursor) return;
    setCursorHistory((prev) => [...prev, currentCursor]);
    setCurrentCursor(data.nextCursor);
    onPaginate(data.nextCursor);
  };

  const handlePrev = () => {
    if (cursorHistory.length === 0) return;
    const prevCursor = cursorHistory[cursorHistory.length - 1] ?? null;
    setCursorHistory((prev) => prev.slice(0, -1));
    setCurrentCursor(prevCursor);
    onPaginate(prevCursor);
  };

  return (
    <WidgetShell
      title="Orders"
      subtitle="Recent company orders with live pagination"
      badge={<Badge tone="accent">{data ? `${filteredOrders.length} shown` : "Syncing"}</Badge>}
      safeAreaInsets={safeAreaInsets}
      actions={
        <div style={{ width: 170 }}>
          <label htmlFor="orders-filter" className="wk-sr-only" style={{ position: "absolute", left: -9999 }}>
            Filter orders
          </label>
          <input
            id="orders-filter"
            type="search"
            className="wk-input"
            placeholder="Filter customer or ID..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter orders by customer, city, or order ID"
          />
        </div>
      }
    >
      {error ? <AlertBanner tone="error" message={error} onDismiss={onDismissError} /> : null}

      {loading && !data ? (
        <LoadingRows rows={5} />
      ) : !data || data.orders.length === 0 ? (
        <EmptyState
          title="No orders found"
          description="No orders match the current filters for this company."
        />
      ) : (
        <>
          <div className="wk-kpis">
            <div className="wk-kpi">
              <div className="wk-kpi-label">Page Orders</div>
              <div className="wk-kpi-value">{filteredOrders.length}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Units</div>
              <div className="wk-kpi-value">{totalUnits}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Page Revenue</div>
              <div className="wk-kpi-value">{formatMoney(pageTotal)}</div>
            </div>
          </div>

          {filteredOrders.length === 0 ? (
            <EmptyState
              title="No matching rows on this page"
              description="Clear the filter or load the next page of orders."
              action={
                <button type="button" className="wk-btn" onClick={() => setSearch("")}>
                  Clear filter
                </button>
              }
            />
          ) : (
            <div className="wk-table-wrap">
              <table className="wk-table">
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Date</th>
                    <th scope="col">Customer</th>
                    <th scope="col" className="wk-num">Items</th>
                    <th scope="col" className="wk-num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredOrders.map((row) => (
                    <tr key={row.order_id}>
                      <td>
                        <span className="wk-mono" style={{ fontWeight: 600 }}>
                          {row.order_id}
                        </span>
                      </td>
                      <td style={{ color: "var(--wk-text-muted)", whiteSpace: "nowrap" }}>
                        {row.order_date}
                      </td>
                      <td>
                        <div style={{ fontWeight: 550 }}>{row.customer_name}</div>
                        {row.city ? (
                          <div style={{ fontSize: 11.5, color: "var(--wk-text-subtle)" }}>{row.city}</div>
                        ) : null}
                      </td>
                      <td className="wk-num" style={{ color: "var(--wk-text-muted)" }}>
                        {row.total_units} ({row.line_count})
                      </td>
                      <td className="wk-num" style={{ fontWeight: 650 }}>
                        {formatMoney(row.total_amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="wk-footer">
            <span style={{ fontSize: 12, color: "var(--wk-text-subtle)" }}>
              Page {cursorHistory.length + 1}
              {data.hasMore ? " · More orders available" : " · End of results"}
            </span>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="wk-btn"
                onClick={handlePrev}
                disabled={busy || cursorHistory.length === 0}
              >
                Previous
              </button>
              <button
                type="button"
                className="wk-btn wk-btn-primary"
                onClick={handleNext}
                disabled={busy || !data.hasMore || !data.nextCursor}
              >
                {busy ? "Loading..." : "Next page"}
              </button>
            </div>
          </div>
        </>
      )}
    </WidgetShell>
  );
}

export function OrdersTableApp({ initialData }: { initialData?: OrdersPayload }) {
  const { isConnected, data, setData, busy, error, setError, safeAreaInsets, callTool } =
    useMcpWidget<OrdersPayload>("OrdersTable");

  const activeData = data ?? initialData ?? null;

  const handlePaginate = async (cursor: string | null) => {
    const next = await callTool<OrdersPayload>("list_orders", cursor ? { cursor } : {});
    if (next) setData(next);
  };

  return (
    <OrdersTableView
      data={activeData}
      loading={!isConnected && !activeData}
      busy={busy}
      error={error}
      safeAreaInsets={safeAreaInsets}
      onDismissError={() => setError(null)}
      onPaginate={handlePaginate}
    />
  );
}
