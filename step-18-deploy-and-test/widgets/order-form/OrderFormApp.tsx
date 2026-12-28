import { useMemo, useState, type FormEvent } from "react";
import { AlertBanner, Badge, EmptyState, LoadingRows, WidgetShell, formatMoney } from "../shared/ui";
import { useMcpWidget } from "../shared/useMcpWidget";

export interface CatalogCustomer {
  customer_id: string;
  name: string;
  city?: string;
}

export interface CatalogProduct {
  product_id: string;
  name: string;
  catalog_price: string;
}

export interface OrderFormCatalogPayload extends Record<string, unknown> {
  orgId: string;
  customers: CatalogCustomer[];
  products: CatalogProduct[];
}

export interface CreatedOrderReceipt extends Record<string, unknown> {
  orderId: string;
  customerId: string;
  orderDate: string;
  lineCount: number;
  totalUnits: number;
  totalAmount: string;
}

interface LineDraft {
  productId: string;
  quantity: number;
}

export function OrderFormView({
  catalog,
  loading,
  busy,
  error,
  safeAreaInsets,
  onDismissError,
  onSubmitOrder,
}: {
  catalog: OrderFormCatalogPayload | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  safeAreaInsets?: { top?: number; right?: number; bottom?: number; left?: number };
  onDismissError?: () => void;
  onSubmitOrder: (payload: {
    customerId: string;
    orderDate: string;
    items: Array<{ productId: string; quantity: number }>;
  }) => Promise<CreatedOrderReceipt | null>;
}) {
  const today = new Date().toISOString().slice(0, 10);
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(today);
  const [lines, setLines] = useState<LineDraft[]>([{ productId: "", quantity: 1 }]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<CreatedOrderReceipt | null>(null);

  const customers = catalog?.customers ?? [];
  const products = catalog?.products ?? [];
  const effectiveCustomerId = customerId || customers[0]?.customer_id || "";

  const productPriceMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of products) map.set(p.product_id, Number(p.catalog_price || 0));
    return map;
  }, [products]);

  const estimatedTotal = useMemo(() => {
    return lines.reduce((sum, line) => {
      const pid = line.productId || products[0]?.product_id || "";
      const price = productPriceMap.get(pid) ?? 0;
      return sum + price * Math.max(0, line.quantity || 0);
    }, 0);
  }, [lines, products, productPriceMap]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    if (!effectiveCustomerId) {
      setLocalError("Please select a customer.");
      return;
    }

    const normalizedItems = lines.map((line) => ({
      productId: line.productId || products[0]?.product_id || "",
      quantity: Number(line.quantity),
    }));

    if (
      normalizedItems.length === 0 ||
      normalizedItems.some((item) => !item.productId || !Number.isInteger(item.quantity) || item.quantity < 1)
    ) {
      setLocalError("Each line item must have a valid product and quantity of at least 1.");
      return;
    }

    const created = await onSubmitOrder({
      customerId: effectiveCustomerId,
      orderDate,
      items: normalizedItems,
    });
    if (created) {
      setReceipt(created);
      setLines([{ productId: products[0]?.product_id ?? "", quantity: 1 }]);
    }
  };

  return (
    <WidgetShell
      title="New Order"
      subtitle="Submit a transactional order with catalog price snapshots"
      badge={<Badge tone="accent">Create Order</Badge>}
      safeAreaInsets={safeAreaInsets}
    >
      {error || localError ? (
        <AlertBanner
          tone="error"
          message={localError ?? error ?? ""}
          onDismiss={() => {
            setLocalError(null);
            onDismissError?.();
          }}
        />
      ) : null}

      {receipt ? (
        <div style={{ display: "grid", gap: 12 }}>
          <AlertBanner
            tone="success"
            message={`Order ${receipt.orderId} created (${receipt.totalUnits} units · ${formatMoney(receipt.totalAmount)}).`}
          />
          <div className="wk-kpis">
            <div className="wk-kpi">
              <div className="wk-kpi-label">Order ID</div>
              <div className="wk-kpi-value wk-mono" style={{ fontSize: 14 }}>{receipt.orderId}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Order Date</div>
              <div className="wk-kpi-value" style={{ fontSize: 15 }}>{receipt.orderDate}</div>
            </div>
            <div className="wk-kpi">
              <div className="wk-kpi-label">Total</div>
              <div className="wk-kpi-value">{formatMoney(receipt.totalAmount)}</div>
            </div>
          </div>
          <div>
            <button type="button" className="wk-btn wk-btn-primary" onClick={() => setReceipt(null)}>
              Place another order
            </button>
          </div>
        </div>
      ) : loading && !catalog ? (
        <LoadingRows rows={5} />
      ) : customers.length === 0 || products.length === 0 ? (
        <EmptyState
          title="Catalog unavailable"
          description="This company needs at least one customer and one product before creating an order."
        />
      ) : (
        <form onSubmit={handleSubmit} style={{ display: "grid", gap: 14 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: 10,
            }}
          >
            <div>
              <label
                htmlFor="order-customer"
                style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
              >
                Customer
              </label>
              <select
                id="order-customer"
                className="wk-select"
                value={effectiveCustomerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={busy}
              >
                {customers.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {c.name}
                    {c.city ? ` (${c.city})` : ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="order-date"
                style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
              >
                Order Date
              </label>
              <input
                id="order-date"
                type="date"
                className="wk-input"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
                required
                disabled={busy}
              />
            </div>
          </div>

          <div style={{ display: "grid", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>Line Items</span>
              <button
                type="button"
                className="wk-btn"
                disabled={busy || lines.length >= 25}
                onClick={() =>
                  setLines((prev) => [...prev, { productId: products[0]?.product_id ?? "", quantity: 1 }])
                }
              >
                + Add item
              </button>
            </div>

            {lines.map((line, index) => {
              const pid = line.productId || products[0]?.product_id || "";
              return (
                <div
                  key={index}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1fr) 76px auto",
                    gap: 8,
                    alignItems: "center",
                  }}
                >
                  <select
                    aria-label={`Product for item ${index + 1}`}
                    className="wk-select"
                    value={pid}
                    disabled={busy}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((row, i) => (i === index ? { ...row, productId: e.target.value } : row)),
                      )
                    }
                  >
                    {products.map((p) => (
                      <option key={p.product_id} value={p.product_id}>
                        {p.name} — {formatMoney(p.catalog_price)}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label={`Quantity for item ${index + 1}`}
                    type="number"
                    min={1}
                    max={10000}
                    className="wk-input wk-num"
                    value={line.quantity}
                    disabled={busy}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((row, i) =>
                          i === index ? { ...row, quantity: Math.max(1, Number(e.target.value || 1)) } : row,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="wk-btn wk-btn-danger-ghost"
                    disabled={busy || lines.length <= 1}
                    aria-label={`Remove item ${index + 1}`}
                    onClick={() => setLines((prev) => prev.filter((_, i) => i !== index))}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
          </div>

          <div className="wk-footer">
            <div>
              <span style={{ fontSize: 12, color: "var(--wk-text-subtle)", marginRight: 6 }}>
                Estimated subtotal:
              </span>
              <strong style={{ fontVariantNumeric: "tabular-nums" }}>
                {formatMoney(estimatedTotal)}
              </strong>
            </div>
            <button type="submit" className="wk-btn wk-btn-primary" disabled={busy}>
              {busy ? "Submitting..." : "Submit Order"}
            </button>
          </div>
        </form>
      )}
    </WidgetShell>
  );
}

export function OrderFormApp({ initialData }: { initialData?: OrderFormCatalogPayload }) {
  const { isConnected, data, busy, error, setError, safeAreaInsets, callTool } =
    useMcpWidget<OrderFormCatalogPayload>("OrderForm");

  const activeCatalog = data ?? initialData ?? null;

  return (
    <OrderFormView
      catalog={activeCatalog}
      loading={!isConnected && !activeCatalog}
      busy={busy}
      error={error}
      safeAreaInsets={safeAreaInsets}
      onDismissError={() => setError(null)}
      onSubmitOrder={async (payload) => callTool<CreatedOrderReceipt>("create_order", payload)}
    />
  );
}
