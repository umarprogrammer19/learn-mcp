# Step 17 Eval Results Summary

- **Generated:** 2026-12-28T15:30:03.650Z
- **Stage 1 (Dataset validation):** PASS (30/30 prompts)
- **Stage 2 (Deterministic tool/argument/widget checks):** PASS (30/30)
- **Stage 3 (Claude API model evaluation):** SKIPPED — ANTHROPIC_API_KEY is not set in environment/.dev.vars; run manual pass in evals/manual-results.md or add ANTHROPIC_API_KEY locally.
- **Stage 4 (Manual Claude & ChatGPT pass):** PENDING (`evals/manual-results.md`)

| ID | Category | Expected Tool(s) | Expected Widget | Deterministic |
| --- | --- | --- | --- | --- |
| eval-01 | sales_summary | `get_sales_summary` | `ui://widgets/sales-chart.html` | PASS |
| eval-02 | sales_summary | `get_sales_summary`, `answer_business_question` | `ui://widgets/sales-chart.html` | PASS |
| eval-03 | sales_summary | `compare_designs` | — | PASS |
| eval-04 | orders_pagination | `list_orders` | `ui://widgets/orders-table.html` | PASS |
| eval-05 | orders_pagination | `list_orders` | `ui://widgets/orders-table.html` | PASS |
| eval-06 | orders_pagination | `describe_schema` | — | PASS |
| eval-07 | customer_product_lookup | `list_orders` | `ui://widgets/orders-table.html` | PASS |
| eval-08 | customer_product_lookup | `find_products` | — | PASS |
| eval-09 | customer_product_lookup | `open_order_form` | `ui://widgets/order-form.html` | PASS |
| eval-10 | drafts | `add_to_draft` | — | PASS |
| eval-11 | drafts | `view_draft` | — | PASS |
| eval-12 | drafts | `submit_draft` | — | PASS |
| eval-13 | drafts | `clear_draft` | — | PASS |
| eval-14 | policy_product_search | `search_sales_policy` | — | PASS |
| eval-15 | policy_product_search | `find_products` | — | PASS |
| eval-16 | company_members | `get_company_settings` | — | PASS |
| eval-17 | company_members | `list_company_members` | — | PASS |
| eval-18 | company_members | `invite_member` | — | PASS |
| eval-19 | reports_tasks | `generate_sales_report`, `start_sales_report` | `ui://widgets/task-status.html` | PASS |
| eval-20 | reports_tasks | `get_report_status` | — | PASS |
| eval-21 | reports_tasks | `approve_report` | — | PASS |
| eval-22 | events_subscriptions | `list_recent_events` | `events://recent` | PASS |
| eval-23 | events_subscriptions | `list_event_subscriptions` | — | PASS |
| eval-24 | events_subscriptions | `poll_events` | — | PASS |
| eval-25 | widgets_nl | `get_sales_summary` | `ui://widgets/sales-chart.html` | PASS |
| eval-26 | ambiguous_abstention | `subscribe_to_events` | — | PASS |
| eval-27 | ambiguous_abstention | `search_sales_policy` | — | PASS |
| eval-28 | permission_confirmation | `remove_member` | — | PASS |
| eval-29 | permission_confirmation | `update_company_settings` | — | PASS |
| eval-30 | permission_confirmation | `unsubscribe_from_events` | — | PASS |
