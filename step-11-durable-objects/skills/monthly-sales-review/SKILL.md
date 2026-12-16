---
name: monthly-sales-review
description: Prepare a structured monthly sales review for the signed-in company using get_sales_summary, list_orders, and get_company_settings, selecting the right widgets and writing an executive summary with recommendations.
---

# Monthly Sales Review

Use this playbook whenever the user asks for a monthly sales review, revenue recap, or performance summary. This skill contains no company-specific data; every query runs against the caller's authenticated company.

## Workflow

1. **Check company context (optional but recommended):**
   - Call `get_company_settings` to see the company's configured currency, fiscal year start month, and high-value sales threshold.
   - If the `company-playbook` skill is also available, load it for the company's own targets, product terms, and sign-off steps.

2. **Pull aggregated revenue and volume:**
   - Call `get_sales_summary` grouped by `month` (which renders the `SalesChart` widget) to inspect month-over-month revenue and order counts.
   - If helpful, call `get_sales_summary` grouped by `product` or `customer` to identify top contributors.

3. **Inspect supporting orders:**
   - Call `list_orders` (which renders the `OrdersTable` widget) to review recent orders, status/dates, and high-value transactions that exceed the company's sales threshold.

4. **Verify policy rules when needed:**
   - Call `search_sales_policy` if the review requires checking discount, refund, or credit terms.

5. **Write the narrative summary:**
   - Report exact totals from the tool results (never estimate or re-add numbers manually).
   - Highlight:
     - **Headline metrics:** total revenue, order count, and month-over-month trend in the company's currency.
     - **Top drivers:** leading products and customers.
     - **Risks & anomalies:** drops, concentration risk, or orders above threshold.
     - **Recommendations:** 2–3 concrete next actions grounded in the observed numbers.
