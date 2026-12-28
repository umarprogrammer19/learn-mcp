# Cross-Client Manual Test Plan — Step 18

> **Status:** PLANNED — **No manual cross-client tests have been executed for Step 18 yet.**
> Record exact observed results, failures, and differences between clients. Do not mark any checkbox until verified against the **production** `/mcp` URL (`https://learn-mcp-step-18.fde-hackathon-second.workers.dev/mcp`).

## Test Accounts & Target Clients
- **Primary clients:** `claude.ai`, Claude Desktop
- **Secondary client:** ChatGPT (custom MCP server / Plugins)
- **Test companies:** Axora (shared tier), Stockroom Enterprise (enterprise tier)
- **Evidence required:** `claude.png` and `chatgpt.png` committed in `step-18-deploy-and-test/` (crop anything private).

---

## 1. Connection & OAuth Smoke Tests
| Check | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | :---: | :---: | :---: | --- |
| Connects via OAuth PKCE + CIMD to `/mcp` | [ ] | [ ] | [ ] | |
| Unauthenticated request challenged properly | [ ] | [ ] | [ ] | |
| Discovers all 32 tools, 4 widgets, and `events://recent` | [ ] | [ ] | [ ] | |
| Switch / verify tenant isolation (Axora vs. Stockroom Enterprise) | [ ] | [ ] | [ ] | |

---

## 2. Read-Only Tools (`sales:read`)
| Tool | Expected Outcome | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | :---: | :---: | :---: |
| `describe_schema` | Returns normalized schema tables/columns | [ ] | [ ] | [ ] |
| `answer_business_question` | Returns grounded answer from own tenant data | [ ] | [ ] | [ ] |
| `compare_designs` | Explains staging vs. normalized schema differences | [ ] | [ ] | [ ] |
| `list_orders` | Paginated orders + renders `orders-table` widget | [ ] | [ ] | [ ] |
| `get_sales_summary` | Monthly/grouped summary + renders `sales-chart` widget | [ ] | [ ] | [ ] |
| `open_order_form` | Opens interactive `order-form` widget | [ ] | [ ] | [ ] |
| `view_draft` | Displays current per-user draft (or empty state) | [ ] | [ ] | [ ] |
| `get_company_settings` | Returns own tenant currency/fiscal/threshold settings | [ ] | [ ] | [ ] |
| `list_my_companies` | Lists signed-in user's companies only | [ ] | [ ] | [ ] |
| `list_company_members` | Lists own tenant members only | [ ] | [ ] | [ ] |
| `search_sales_policy` | Searches own tenant policy passages (after prod seeding) | [ ] | [ ] | [ ] |
| `find_products` | Semantic/keyword product lookup in own tenant | [ ] | [ ] | [ ] |
| `get_import_status` | Returns status for own tenant import job; denies other tenant | [ ] | [ ] | [ ] |
| `get_report_status` | Returns status for own tenant report run; denies other tenant | [ ] | [ ] | [ ] |

---

## 3. Order & Draft Mutation Tools (`sales:write`)
| Tool | Expected Outcome | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | :---: | :---: | :---: |
| `add_to_draft` | Adds item to per-user DO draft | [ ] | [ ] | [ ] |
| `clear_draft` | **Requires explicit confirmation** (`requestState`); cancel preserves draft | [ ] | [ ] | [ ] |
| `submit_draft` | Creates order idempotently and clears draft | [ ] | [ ] | [ ] |
| `create_order` | Creates order in own tenant and appends outbox event | [ ] | [ ] | [ ] |

---

## 4. Reports & MCP Tasks (`reports:write`)
| Tool | Expected Outcome | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | :---: | :---: | :---: |
| `generate_sales_report` | Starts Task/Workflow + renders `task-status` widget (record Tasks negotiation status honestly) | [ ] | [ ] | [ ] |
| `start_sales_report` | Fallback Workflow start returns run ID | [ ] | [ ] | [ ] |

---

## 5. Events & Subscriptions (`events:read` / `events:write`)
| Tool / Resource | Expected Outcome | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | :---: | :---: | :---: |
| `events://recent` (resource) | Returns own tenant recent events only | [ ] | [ ] | [ ] |
| `list_recent_events` | Lists recent events in own tenant | [ ] | [ ] | [ ] |
| `list_event_subscriptions` | Lists active subscriptions | [ ] | [ ] | [ ] |
| `poll_events` | Polls new events with deduplication | [ ] | [ ] | [ ] |
| `subscribe_to_events` | Creates subscription in own tenant | [ ] | [ ] | [ ] |
| `unsubscribe_from_events` | **Requires explicit confirmation** before removing subscription | [ ] | [ ] | [ ] |

---

## 6. Admin-Only Tools (`admin` scope + D1 `role === "admin"`)
| Tool | Expected Outcome | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | :---: | :---: | :---: |
| `invite_member` | Creates invitation for admin; denies member | [ ] | [ ] | [ ] |
| `remove_member` | **Requires explicit confirmation**; denies member | [ ] | [ ] | [ ] |
| `update_company_settings` | **Requires explicit confirmation** for consequential updates; denies member | [ ] | [ ] | [ ] |
| `update_company_playbook` | Updates own tenant playbook; denies member | [ ] | [ ] | [ ] |
| `add_policy_document` | Adds/indexes own tenant policy doc; denies member | [ ] | [ ] | [ ] |
| `bulk_import_orders` | Enqueues async import job; denies member | [ ] | [ ] | [ ] |
| `approve_report` | **Requires explicit confirmation**; resumes Workflow; denies member | [ ] | [ ] | [ ] |

---

## 7. MCP Apps Widgets Verification
| Widget URI | Render & Interaction Checks | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | :---: | :---: | :---: |
| `ui://widgets/orders-table.html` | Renders rows, pagination, empty/error states, no console errors | [ ] | [ ] | [ ] |
| `ui://widgets/sales-chart.html` | Renders grouped totals matching oracle, responsive layout | [ ] | [ ] | [ ] |
| `ui://widgets/order-form.html` | Form validation, submit/draft callback, error display | [ ] | [ ] | [ ] |
| `ui://widgets/task-status.html` | Shows status transitions, approval/cancel states | [ ] | [ ] | [ ] |

---

## 8. Observed Cross-Client Differences
- **Status:** `PENDING — populate during actual manual tests.`
- Record differences in: widget sandboxing/sizing, elicitation/confirmation UX, MCP Tasks capability negotiation, and tool-selection choices.
