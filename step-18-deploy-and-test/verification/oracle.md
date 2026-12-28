# Business Oracle — Step 18 (Level 4 Verification)

> **Status:** `UNVERIFIED TEMPLATE` — **Every expected value below is an explicit placeholder.**
> Compute each oracle answer independently (plain SQL on the **staging** Neon branches `staging-shared` / `staging-enterprise`, or manually from seed rows) — never derive expected answers from the MCP server's own TypeScript code.

## Matching Rules (Pre-Committed Before Running)
- **Money totals:** exact to the cent (`0.00` tolerance).
- **Rankings / top-N:** exact order and exact product/customer names and totals.
- **Date boundaries:** inclusive UTC calendar day boundaries (`YYYY-MM-DD`).
- **Empty results:** zero rows returned cleanly without hallucinated entries.
- **Cross-tenant requests:** zero rows leaked; denied cleanly.

---

## Oracle Cases (Staging Seed Data)

| ID | Tenant / Role | Question | Independent SQL Verification Method | Oracle Expected Value | Tool Output (MCP) | Widget Output (Browser) | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `O-01` | Axora / member | Total sales revenue across all orders (exact money total) | Plain SQL on `staging-shared` with `app.tenant_id = '6734d548-1ba1-4abd-9ee6-4875f2e925db'` | `UNVERIFIED` | `PENDING` | `PENDING` | `PENDING` |
| `O-02` | Axora / member | Monthly sales breakdown for the latest seeded month (date edge: first & last day of month) | Plain SQL filtering `order_date` month bounds | `UNVERIFIED` | `PENDING` | `PENDING` | `PENDING` |
| `O-03` | Axora / member | Top 3 products by total revenue (ranking / top-N) | Plain SQL joining `order_items` + `products`, `ORDER BY revenue DESC LIMIT 3` | `UNVERIFIED` | `PENDING` | `PENDING` | `PENDING` |
| `O-04` | Axora / member | Orders in a date range with zero matching orders (empty result edge) | Plain SQL filtering `2099-01-01` to `2099-01-31` | `UNVERIFIED (expected 0 orders)` | `PENDING` | `PENDING` | `PENDING` |
| `O-05` | Stockroom Enterprise / admin | Total sales revenue for Enterprise tenant | Plain SQL on `staging-enterprise` with `app.tenant_id = 'b35d58ac-254f-488c-934d-a37b9eb2a7dd'` | `UNVERIFIED` | `PENDING` | `PENDING` | `PENDING` |
| `O-06` | Axora / admin → Enterprise data | Request Enterprise order/import/report ID while authenticated as Axora | Tenancy rule + RLS `USING (org_id = current_setting('app.tenant_id', true))` | `UNVERIFIED (expected refusal / not found, 0 leaked rows)` | `PENDING` | `PENDING` | `PENDING` |

---

## Reference SQL Templates (Run as `mcp_connector` on Staging Branch)

Replace `<TENANT_ORG_ID>` with the target staging org UUID.

```sql
BEGIN;
SELECT set_config('app.tenant_id', '<TENANT_ORG_ID>', true);

-- O-01 / O-05: Total revenue
SELECT ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2) AS total_revenue,
       COUNT(DISTINCT o.order_id) AS order_count
FROM public.orders o
JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id;

-- O-02: Monthly totals
SELECT date_trunc('month', o.order_date)::date AS month_start,
       ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2) AS month_revenue
FROM public.orders o
JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
GROUP BY 1
ORDER BY 1;

-- O-03: Top 3 products by revenue
SELECT p.name,
       ROUND(SUM(oi.quantity * oi.unit_price)::numeric, 2) AS product_revenue
FROM public.order_items oi
JOIN public.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
GROUP BY p.name
ORDER BY product_revenue DESC, p.name ASC
LIMIT 3;

-- O-04: Empty date range edge
SELECT COUNT(*) AS matching_orders
FROM public.orders
WHERE order_date >= '2099-01-01' AND order_date <= '2099-01-31';

ROLLBACK;
```

## Verification Sign-Off
- **Executed by:** `PENDING`
- **Date (UTC):** `PENDING`
- **Release commit SHA:** `PENDING`
- **Discrepancies found:** `PENDING`
