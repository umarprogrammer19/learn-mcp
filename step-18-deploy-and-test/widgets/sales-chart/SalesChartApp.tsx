import { useMemo, useState } from "react";
import { AlertBanner, Badge, EmptyState, LoadingRows, WidgetShell, formatMoney } from "../shared/ui";
import { useMcpWidget } from "../shared/useMcpWidget";

export type GroupByDimension = "month" | "product" | "customer";

export interface SalesGroupRow {
  period?: string;
  product_id?: string;
  product_name?: string;
  category_name?: string;
  customer_id?: string;
  customer_name?: string;
  city?: string;
  order_count: number;
  units_sold: number;
  revenue: string;
}

export interface SalesSummaryPayload extends Record<string, unknown> {
  orgId: string;
  groupBy: GroupByDimension;
  totals: {
    orderCount: number;
    unitsSold: number;
    totalRevenue: string;
  };
  groups: SalesGroupRow[];
  groupCount: number;
}

function getGroupLabel(row: SalesGroupRow, groupBy: GroupByDimension): string {
  if (groupBy === "month") return row.period ?? "Unknown";
  if (groupBy === "product") return row.product_name ?? row.product_id ?? "Product";
  return row.customer_name ?? row.customer_id ?? "Customer";
}

export function SalesChartView({
  data,
  loading,
  busy,
  error,
  safeAreaInsets,
  onDismissError,
  onChangeGroupBy,
}: {
  data: SalesSummaryPayload | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  safeAreaInsets?: { top?: number; right?: number; bottom?: number; left?: number };
  onDismissError?: () => void;
  onChangeGroupBy: (groupBy: GroupByDimension) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const items = useMemo(() => {
    const groups = data?.groups ?? [];
    const groupBy = data?.groupBy ?? "month";
    const parsed = groups.map((g) => ({
      label: getGroupLabel(g, groupBy),
      revenue: Number(g.revenue || 0),
      orders: Number(g.order_count || 0),
      units: Number(g.units_sold || 0),
    }));
    const maxRev = parsed.reduce((m, r) => Math.max(m, r.revenue), 0);
    return parsed.map((item) => ({
      ...item,
      pct: maxRev > 0 ? Math.max(4, Math.round((item.revenue / maxRev) * 100)) : 0,
    }));
  }, [data]);

  const activeItem = activeIndex !== null ? items[activeIndex] ?? null : null;

  return (
    <WidgetShell
      title="Sales Summary"
      subtitle="Aggregated company revenue breakdown"
      badge={<Badge tone="teal">{data?.groupBy ? `By ${data.groupBy}` : "Analytics"}</Badge>}
      safeAreaInsets={safeAreaInsets}
      actions={
        <div className="wk-segmented" role="group" aria-label="Group sales by">
          {(["month", "product", "customer"] as const).map((dim) => (
            <button
              key={dim}
              type="button"
              disabled={busy}
              aria-pressed={(data?.groupBy ?? "month") === dim}
              onClick={() => {
                setActiveIndex(null);
                onChangeGroupBy(dim);
              }}
            >
              {dim.charAt(0).toUpperCase() + dim.slice(1)}
            </button>
          ))}
        </div>
      }
    >
      {error ? <AlertBanner tone="error" message={error} onDismiss={onDismissError} /> : null}

      {loading && !data ? (
        <LoadingRows rows={5} />
      ) : !data || items.length === 0 ? (
        <EmptyState
          title="No sales data yet"
          description="Once orders are recorded for this company, revenue charts will appear here."
        />
      ) : (
        <>
          <div className="wk-kpis">
            <div className="wk-kpi">
              <div className="wk-kpi-label">Total Revenue</div>
              <div className="wk-kpi-value">{formatMoney(data.totals.totalRevenue)}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Orders</div>
              <div className="wk-kpi-value">{data.totals.orderCount}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Units Sold</div>
              <div className="wk-kpi-value">{data.totals.unitsSold}</div>
            </div>
          </div>

          <div
            style={{
              padding: "12px 14px",
              borderRadius: "var(--wk-radius-sm)",
              border: "1px solid var(--wk-border)",
              background: "var(--wk-bg)",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 10,
                fontSize: 12,
                color: "var(--wk-text-subtle)",
              }}
            >
              <span>
                {activeItem
                  ? `${activeItem.label}: ${formatMoney(activeItem.revenue)} (${activeItem.orders} orders, ${activeItem.units} units)`
                  : "Hover or focus a bar to inspect breakdown"}
              </span>
              {busy ? <Badge tone="accent">Updating...</Badge> : null}
            </div>

            <div style={{ display: "grid", gap: 9 }} role="list" aria-label="Revenue by group">
              {items.map((item, idx) => {
                const isActive = activeIndex === idx;
                return (
                  <button
                    key={item.label}
                    type="button"
                    role="listitem"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onFocus={() => setActiveIndex(idx)}
                    onMouseLeave={() => setActiveIndex(null)}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "minmax(95px, 150px) 1fr auto",
                      alignItems: "center",
                      gap: 10,
                      width: "100%",
                      padding: "4px 6px",
                      borderRadius: 6,
                      border: "none",
                      background: isActive ? "var(--wk-surface-muted)" : "transparent",
                      color: "var(--wk-text)",
                      fontFamily: "inherit",
                      textAlign: "left",
                      cursor: "pointer",
                      transition: "background-color 120ms ease",
                    }}
                  >
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: isActive ? 650 : 500,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={item.label}
                    >
                      {item.label}
                    </span>
                    <div
                      style={{
                        height: 12,
                        borderRadius: 999,
                        background: "var(--wk-surface-muted)",
                        overflow: "hidden",
                      }}
                      aria-hidden="true"
                    >
                      <div
                        style={{
                          width: `${item.pct}%`,
                          height: "100%",
                          borderRadius: 999,
                          background:
                            idx === 0
                              ? "linear-gradient(90deg, var(--wk-accent), var(--wk-teal))"
                              : "var(--wk-accent)",
                          opacity: isActive || activeIndex === null ? 1 : 0.65,
                          transition: "width 260ms ease, opacity 140ms ease",
                        }}
                      />
                    </div>
                    <span
                      className="wk-num"
                      style={{ fontSize: 12.5, fontWeight: 600, minWidth: 76 }}
                    >
                      {formatMoney(item.revenue)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </WidgetShell>
  );
}

export function SalesChartApp({ initialData }: { initialData?: SalesSummaryPayload }) {
  const { isConnected, data, setData, busy, error, setError, safeAreaInsets, callTool } =
    useMcpWidget<SalesSummaryPayload>("SalesChart");

  const activeData = data ?? initialData ?? null;

  const handleGroupBy = async (groupBy: GroupByDimension) => {
    const next = await callTool<SalesSummaryPayload>("get_sales_summary", { groupBy });
    if (next) setData(next);
  };

  return (
    <SalesChartView
      data={activeData}
      loading={!isConnected && !activeData}
      busy={busy}
      error={error}
      safeAreaInsets={safeAreaInsets}
      onDismissError={() => setError(null)}
      onChangeGroupBy={handleGroupBy}
    />
  );
}
