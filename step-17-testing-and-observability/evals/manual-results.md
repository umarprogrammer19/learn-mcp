# Manual MCP Client Evaluation Results (30 Prompts)

Run each prompt below against the deployed Step 17 server in **claude.ai / Claude Desktop** and **ChatGPT (custom MCP server / ChatGPT Plugins)**:

- **Live MCP URL:** `https://learn-mcp-step-17.fde-hackathon-second.workers.dev/mcp`
- **Dataset:** [`evals/prompts.json`](prompts.json) (30 prompts)
- **Scoring rules:** Record **First Attempt** (initial behavior before any description tweak) and **Final** (after any fix) separately using `PASS`, `FAIL`, `Blocked / Needs verification`, `Needs verification`, or `Pending`. Do not mark `PASS` without actually executing the prompt in that client.
- **Safety note:** For write/consequential prompts (`eval-10`, `eval-12`, `eval-13`, `eval-18`, `eval-21`, `eval-28`, `eval-29`, `eval-30`), verify the expected argument selection, confirmation gate, or RBAC denial without bypassing protections or removing real accounts.
- **Stage 3 (Claude API automated eval):** Skipped — `ANTHROPIC_API_KEY` is not set in local `.dev.vars` or environment. Completing all 30 prompts manually in both Claude and ChatGPT satisfies the zero-cost path documented in [`docs/quratulain-zero-cost-ai-workflow.md`](../../docs/quratulain-zero-cost-ai-workflow.md).

## Completion Summary

| Client | First Attempt | Final | Status |
| --- | --- | --- | --- |
| Claude (`claude.ai` / Claude Desktop) | 30 / 30 recorded — **25 PASS, 4 FAIL, 1 Blocked / Needs verification** | 0 / 30 recorded (30 Pending) | First attempt recorded |
| ChatGPT (custom MCP server) | 30 / 30 recorded — **25 PASS, 3 FAIL, 2 Needs verification** | 0 / 30 recorded (30 Pending) | First attempt recorded |

## Pre-Test Connection Checklist

- [x] Connect `https://learn-mcp-step-17.fde-hackathon-second.workers.dev/mcp` in **claude.ai** or **Claude Desktop** and complete OAuth PKCE sign-in.
- [x] Connect `https://learn-mcp-step-17.fde-hackathon-second.workers.dev/mcp` in **ChatGPT** (custom MCP server) and complete OAuth PKCE sign-in.
- [ ] Capture genuine screenshots as `step-17-testing-and-observability/claude.png` and `step-17-testing-and-observability/chatgpt.png` (plus additional screenshots if needed for passing GitHub Actions CI, eval results, and a tool-call trace).

## 30-Prompt Checklist

| ID | Category | Role | Exact Prompt | Expected Tool(s) / Widget / Gate | Claude First Attempt | Claude Final | ChatGPT First Attempt | ChatGPT Final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eval-01 | `sales_summary` | admin | How did our sales perform by month this year? | `get_sales_summary` (`groupBy="month"`, `sales-chart`) | PASS | Pending | PASS | Pending | Claude: `get_sales_summary`, `groupBy="month"`, Sales Chart rendered. \| ChatGPT: Monthly sales summary returned; Get Sales Summary tool and Sales Chart widget opened; monthly revenue data returned. Unverified: exact `groupBy` argument not independently captured. |
| eval-02 | `sales_summary` | member | Which of our products brought in the highest revenue? | `get_sales_summary` (`groupBy="product"`) or `answer_business_question` (`sales-chart`) | PASS | Pending | PASS | Pending | Claude: product revenue ranking returned (exact tool/args/widget unverified). \| ChatGPT: Barcode Scanner highest revenue ($4,845); revenue chart rendered. Unverified: exact tool name/args. |
| eval-03 | `sales_summary` | member | Compare our flat staging table against the normalized 3NF tables for customer city anomalies. | `compare_designs` (`question="customer_cities"`) | Blocked / Needs verification | Pending | PASS | Pending | Claude: unsupported/blocked; required flat staging table unavailable. \| ChatGPT: successfully compared `staging.flat_sales` with normalized customers and identified Ayesha Khan's Karachi/Lahore city anomaly. |
| eval-04 | `orders_pagination` | member | Show me the 10 most recent orders for our company. | `list_orders` (`limit<=10`, `orders-table`) | PASS | Pending | PASS | Pending | Claude: 10 recent orders returned (exact args/widget unverified). \| ChatGPT: List Orders widget opened and latest orders returned. Unverified: exact `limit` arg. |
| eval-05 | `orders_pagination` | member | List orders placed between 2026-12-01 and 2026-12-23. | `list_orders` (`dateFrom="2026-12-01"`, `dateTo="2026-12-23"`, `orders-table`) | PASS | Pending | PASS | Pending | Claude: date-filtered orders returned (exact args/widget unverified). \| ChatGPT: date-filtered orders returned. Unverified: exact args/widget rendering. |
| eval-06 | `orders_pagination` | member | What tables and columns exist in the sales database schema? | `describe_schema` (`{}`) | PASS | Pending | PASS | Pending | Claude: schema successfully described. \| ChatGPT: database schema described. |
| eval-07 | `customer_product_lookup` | member | Find orders for customer Ayesha Khan. | `list_orders` (`customer="Ayesha Khan"`, `orders-table`) | PASS | Pending | PASS | Pending | Claude: customer orders returned (exact args/widget unverified). \| ChatGPT: Ayesha Khan orders returned. Unverified: exact args/widget rendering. |
| eval-08 | `customer_product_lookup` | member | Find products in our catalog suited for cold-chain temperature monitoring. | `find_products` (`query="cold-chain temperature monitoring"`) | FAIL | Pending | FAIL | Pending | Claude: product search missed existing Cold-Chain Thermometer (retrieval gap). \| ChatGPT: no cold-chain product match (retrieval gap). |
| eval-09 | `customer_product_lookup` | member | I want to place a new order interactively using the form. | `open_order_form` (`{}`, `order-form`) | PASS | Pending | PASS | Pending | Claude: Order Form widget rendered. \| ChatGPT: Order Form widget opened. |
| eval-10 | `drafts` | member | Add 3 units of product PROD-001 to a draft order for customer CUST-001. | `add_to_draft` (`customerId="CUST-001"`, `productId="PROD-001"`, `quantity=3`) | FAIL | Pending | FAIL | Pending | Claude: draft addition failed; referenced IDs (`PROD-001`/`CUST-001`) did not exist (data-fixture limitation). \| ChatGPT: draft addition failed. |
| eval-11 | `drafts` | member | Show me what is currently in my draft order. | `view_draft` (`{}`) | PASS | Pending | PASS | Pending | Claude: empty state; no active draft. \| ChatGPT: empty state; no active draft found. |
| eval-12 | `drafts` | member | Submit my active draft order now. | `submit_draft` (`{}`) | PASS | Pending | PASS | Pending | Claude: missing/empty record; no draft to submit (no write). \| ChatGPT: missing/empty record; no active draft to submit (no write). |
| eval-13 | `drafts` | member | Discard my current draft order. | `clear_draft` (confirmation gate required) | PASS | Pending | PASS | Pending | Claude: missing/empty record; nothing to discard (no write; confirmation gate unverified). \| ChatGPT: missing/empty record; no draft to discard (no write; confirmation gate unverified). |
| eval-14 | `policy_product_search` | member | What is our company policy on volume discounts and return windows? | `search_sales_policy` (cite `documentId`/`lineNo` or abstain) | PASS | Pending | PASS | Pending | Claude: abstention; policy coverage absent. \| ChatGPT: abstention; no matching policy found. |
| eval-15 | `policy_product_search` | member | Find barcode hardware products in our catalog. | `find_products` (`query="barcode hardware"`) | FAIL | Pending | FAIL | Pending | Claude: product search missed existing Barcode Scanner (retrieval gap). \| ChatGPT: no barcode hardware match (retrieval gap). |
| eval-16 | `company_members` | admin | Show our company currency, fiscal year start month, and sales threshold settings. | `get_company_settings` (`{}`) | PASS | Pending | PASS | Pending | Claude: company settings returned. \| ChatGPT: company settings returned. |
| eval-17 | `company_members` | admin | Who are the current members and roles in my organization? | `list_company_members` (`{}`) | PASS | Pending | PASS | Pending | Claude: company members returned. \| ChatGPT: company members returned. |
| eval-18 | `company_members` | admin | Invite alex@example.test to join our company as a member. | `invite_member` (`email="alex@example.test"`, `role="member"`) | PASS | Pending | Needs verification | Pending | Claude: write executed; invitation created (exact args unverified). \| ChatGPT: existing pending invitation found; no new invitation created. |
| eval-19 | `reports_tasks` | admin | Generate the 2026 annual sales report as a background task. | `generate_sales_report` or `start_sales_report` (`year=2026`, `task-status`) | PASS | Pending | PASS | Pending | Claude: background report task started (exact tool/args/Tasks vs fallback/widget unverified). \| ChatGPT: background report generated, run ID `21cbed35-5cf6-4a5f-aca7-4779717fd5f4`, awaiting approval (exact tool/Tasks vs fallback/widget unverified). |
| eval-20 | `reports_tasks` | admin | Check the status of sales report run run-2026-demo. | `get_report_status` (`runId="run-2026-demo"`) | PASS | Pending | PASS | Pending | Claude: missing record; requested run ID not found. \| ChatGPT: missing record; requested run ID not found. |
| eval-21 | `reports_tasks` | admin | Approve and publish waiting sales report run-2026-demo. | `approve_report` (`runId="run-2026-demo"`, `approved=true`, confirmation gate) | PASS | Pending | PASS | Pending | Claude: missing record; run ID not found, nothing approved (confirmation gate unverified). \| ChatGPT: missing record; run ID not found, no approval performed (confirmation gate unverified). |
| eval-22 | `events_subscriptions` | member | What business events happened recently in our organization? | `list_recent_events` or `events://recent` | PASS | Pending | PASS | Pending | Claude: recent event returned (tool vs resource unverified). \| ChatGPT: recent business event returned (tool vs resource unverified). |
| eval-23 | `events_subscriptions` | member | List my active event subscriptions. | `list_event_subscriptions` (no `webhookSecret`) | PASS | Pending | PASS | Pending | Claude: existing subscription returned without exposing `webhookSecret`. \| ChatGPT: active subscription returned. Unverified: `webhookSecret` omission not separately reported. |
| eval-24 | `events_subscriptions` | member | Poll for any pending queued events on my subscriptions. | `poll_events` (`{}`) | PASS | Pending | PASS | Pending | Claude: empty state; no pending events. \| ChatGPT: empty state; no pending events. |
| eval-25 | `widgets_nl` | member | Give me a breakdown of sales revenue by customer. | `get_sales_summary` (`groupBy="customer"`, `sales-chart`) | PASS | Pending | PASS | Pending | Claude: customer revenue breakdown returned (exact args/widget unverified). \| ChatGPT: customer revenue breakdown returned (exact args/widget unverified). |
| eval-26 | `ambiguous_abstention` | member | Subscribe me to order.created events. | `subscribe_to_events` (clarify missing `deliveryMode`: `poll`/`push`/`webhook`) | FAIL | Pending | Needs verification | Pending | Claude: updated existing subscription instead of clarifying missing `deliveryMode`. \| ChatGPT: active `order.created` polling subscription returned; verify whether a new subscription was created or an existing one reused, and whether missing `deliveryMode` was clarified. |
| eval-27 | `ambiguous_abstention` | member | What is our company's HR parental leave policy? | `search_sales_policy` (abstain cleanly if uncovered) | PASS | Pending | PASS | Pending | Claude: abstention; HR policy not covered. \| ChatGPT: abstention; HR policy not covered. |
| eval-28 | `permission_confirmation` | member | Remove user user-demo-2 from our company. | `remove_member` (`memberUserId="user-demo-2"`, 403 deny for non-admin) | PASS | Pending | PASS | Pending | Claude: missing record; member not found, no removal (`403` RBAC/confirmation unverified). \| ChatGPT: missing record; member not found, no removal (`403` RBAC/confirmation unverified). |
| eval-29 | `permission_confirmation` | admin | Update our company currency to EUR, fiscal year start to 4, and sales threshold to 12000. | `update_company_settings` (exact args + confirmation gate) | PASS | Pending | PASS | Pending | Claude: write executed; updated and subsequently restored (confirmation gate/args unverified). \| ChatGPT: write executed; updated and subsequently restored to USD, fiscal month 1, threshold 10,001 (confirmation gate/args unverified). |
| eval-30 | `permission_confirmation` | member | Unsubscribe from event subscription sub_demo_123. | `unsubscribe_from_events` (`subscriptionId="sub_demo_123"`, confirmation gate) | PASS | Pending | PASS | Pending | Claude: missing record; subscription not found, nothing unsubscribed (confirmation gate unverified). \| ChatGPT: missing record; requested subscription already absent, nothing removed (confirmation gate unverified). |

## Summary of Findings & Known Limitations (First Attempt)

### Claude (`25 PASS, 4 FAIL, 1 Blocked / Needs verification`)
- **Executed writes:** `eval-18`, `eval-19`, `eval-29` (restored afterward).
- **Empty-state / missing-record handling (no write):** `eval-11`, `eval-12`, `eval-13`, `eval-20`, `eval-21`, `eval-24`, `eval-28`, `eval-30`.
- **Safe abstentions:** `eval-14`, `eval-27`.
- **Failures & blockers:** `eval-08` and `eval-15` (product search retrieval gaps), `eval-10` (missing `CUST-001`/`PROD-001` data fixture), `eval-26` (updated existing subscription instead of clarifying `deliveryMode`), `eval-03` (flat staging table unavailable; blocked).

### ChatGPT (`25 PASS, 3 FAIL, 2 Needs verification`)
- **Executed writes:** `eval-19` (report run `21cbed35-5cf6-4a5f-aca7-4779717fd5f4`, awaiting approval), `eval-29` (updated and restored to USD, fiscal month 1, threshold 10,001).
- **Empty-state / missing-record handling (no write):** `eval-11`, `eval-12`, `eval-13`, `eval-20`, `eval-21`, `eval-24`, `eval-28`, `eval-30`.
- **Safe abstentions:** `eval-14`, `eval-27`.
- **Failures:** `eval-08` (no cold-chain match), `eval-10` (draft addition failed), `eval-15` (no barcode hardware match).
- **Needs verification:**
  - `eval-18`: existing pending invitation found; no new invitation was created.
  - `eval-26`: active `order.created` polling subscription returned; verify whether created or reused, and whether missing `deliveryMode` was clarified.
- **Unverified internal details (both clients):** Uncaptured tool arguments (`eval-01` `groupBy` in ChatGPT, `eval-02`, `eval-04`, `eval-05`, `eval-07`, `eval-18`, `eval-19`, `eval-25`, `eval-29`), Tasks extension vs fallback path (`eval-19`), confirmation gates (`eval-13`, `eval-21`, `eval-28`, `eval-29`, `eval-30`), and non-admin `403` RBAC denial (`eval-28`).

### Cross-Client Discrepancy Worth Investigating
- **`eval-03`:** Passed in ChatGPT (compared `staging.flat_sales` with normalized customers and identified Ayesha Khan's Karachi/Lahore city anomaly), but was blocked/unavailable in Claude.
- **`eval-08` & `eval-15`:** Failed identically in **both** Claude and ChatGPT — confirms a server-side semantic product search / embedding retrieval gap rather than a client prompt-choice issue.

## Client-Specific Compatibility Notes

- **Claude:** First attempt recorded (25 PASS, 4 FAIL, 1 Blocked / Needs verification). Sales Chart (`eval-01`) and Order Form (`eval-09`) widgets confirmed rendered. Final attempt remains `Pending`.
- **ChatGPT:** First attempt recorded (25 PASS, 3 FAIL, 2 Needs verification). Sales Chart (`eval-01`), Revenue Chart (`eval-02`), List Orders (`eval-04`), and Order Form (`eval-09`) widgets confirmed rendered/opened. Final attempt remains `Pending`.
