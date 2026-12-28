import type { CSSProperties, ReactNode } from "react";

export function WidgetShell({
  title,
  subtitle,
  badge,
  actions,
  safeAreaInsets,
  children,
}: {
  title: string;
  subtitle?: string;
  badge?: ReactNode;
  actions?: ReactNode;
  safeAreaInsets?: { top?: number; right?: number; bottom?: number; left?: number };
  children: ReactNode;
}) {
  const style: CSSProperties | undefined = safeAreaInsets
    ? {
        paddingTop: safeAreaInsets.top ? `${safeAreaInsets.top}px` : undefined,
        paddingRight: safeAreaInsets.right ? `${safeAreaInsets.right}px` : undefined,
        paddingBottom: safeAreaInsets.bottom ? `${safeAreaInsets.bottom}px` : undefined,
        paddingLeft: safeAreaInsets.left ? `${safeAreaInsets.left}px` : undefined,
      }
    : undefined;

  return (
    <div style={style}>
      <section className="wk-shell" aria-label={title}>
        <header className="wk-header">
          <div className="wk-title-group">
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h1 className="wk-title">{title}</h1>
              {badge}
            </div>
            {subtitle ? <p className="wk-subtitle">{subtitle}</p> : null}
          </div>
          {actions ? <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>{actions}</div> : null}
        </header>
        <div className="wk-body">{children}</div>
      </section>
    </div>
  );
}

export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "teal" | "success";
}) {
  return <span className={`wk-badge wk-badge-${tone}`}>{children}</span>;
}

export function AlertBanner({
  tone,
  message,
  onDismiss,
}: {
  tone: "error" | "success";
  message: string;
  onDismiss?: () => void;
}) {
  return (
    <div className={`wk-alert wk-alert-${tone}`} role={tone === "error" ? "alert" : "status"}>
      <span>{message}</span>
      {onDismiss ? (
        <button type="button" className="wk-btn" style={{ height: 24, padding: "0 8px", fontSize: 11 }} onClick={onDismiss}>
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="wk-empty">
      <p className="wk-empty-title">{title}</p>
      <p style={{ margin: "0 0 12px", fontSize: 13 }}>{description}</p>
      {action}
    </div>
  );
}

export function LoadingRows({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading data" style={{ display: "grid", gap: "10px" }}>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="wk-skeleton"
          style={{ width: i % 2 === 0 ? "100%" : "86%", height: i === 0 ? 22 : 16 }}
        />
      ))}
    </div>
  );
}

export function formatMoney(value: string | number, currency = "USD"): string {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return String(value);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(num);
  } catch {
    return `${currency} ${num.toFixed(2)}`;
  }
}
