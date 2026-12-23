Live server: https://learn-mcp-step-15.fde-hackathon-second.workers.dev/mcp

# Step 15 Notes: Events

Route: FDE Hackathon

## What I built and how to run it

Step 15 adds the MCP Events extension (`io.modelcontextprotocol/events`), a Neon transactional outbox, Cloudflare Queue-based asynchronous event delivery, per-user subscription and deduplication state, and a `list_recent_events` fallback tool to the remote MCP sales server.

### Deployment & Resource IDs
- **Cloudflare Profile:** `second-account` (`fde-hackathon-second.workers.dev`)
- **Worker:** `learn-mcp-step-15` (Version ID: `1a1070f9-77db-430d-8375-a2966baf75b7`, deployed `2026-12-23`, `compatibilityDate: "2026-12-23"`)
- **Live MCP Endpoint:** `https://learn-mcp-step-15.fde-hackathon-second.workers.dev/mcp`
- **D1 Auth Database:** `learn-mcp-step-15-auth` (`494de263-d877-4a18-b407-8cd6caeb2753`) — `0002_relay_nonces.sql`, `initial.sql`, and `0003_tenants.sql` applied; `Axora` and `Stockroom Enterprise` admins provisioned
- **KV Namespace:** `learn-mcp-step-15-kv` (`af49e099c8244c16b28fdf0486432578`)
- **Queues:**
  - `learn-mcp-step-15-order-imports` (`f08417be4cc04a648dee52c921121e68`) + DLQ `learn-mcp-step-15-order-imports-dlq` (`0fdc36c8704f4372a6f66d6edaa76924`)
  - `learn-mcp-step-15-events` (`a68e1adbd8dc44c1b86a0a54f71a047f`) + DLQ `learn-mcp-step-15-events-dlq` (`435f22c1bbc54e0e99394af630b7a4d2`)
- **Workflow:** `learn-mcp-step-15-sales-report` (`GenerateSalesReportWorkflow`)
- **Durable Object:** `USER_STATE` (`UserState`, SQLite-backed)
- **Neon Project:** `lucky-hill-53079127` (`aws-us-east-2`)
  - Shared branch: `step-15` (`br-dark-fog-bno0vgpt`) — migrations `001`–`014` (`014_events_outbox.sql`) applied
  - Enterprise branch: `step-15-enterprise` (`br-long-hall-bn92w2qh`) — migrations `001`–`014` (`014_events_outbox.sql`) applied

### Events, Outbox & Tools
- **Business events (`src/events.ts`):**
  - `order.created`: small payload (`eventId`, `orgId`, `occurredAt`, `orderId`, `orderDate`, `totalAmount`, `lineCount`, `totalUnits`, `customerId`, `customerName`, `suggestedAction`), omitting full customer PII.
  - `sales.threshold_reached`: emitted when monthly sales for `YYYY-MM` reach `company_settings.sales_threshold` (default `10000.00`), carrying `month`, `monthlyTotal`, `thresholdAmount`, `triggerOrderId`, and `suggestedAction`.
- **Transactional outbox (`db/migrations/014_events_outbox.sql`, `src/sales-queries.ts`):** `runCreateOrder` inserts outbox rows inside the same `forTenant` PostgreSQL transaction (with forced RLS on `public.event_outbox`), so rolled-back orders never emit events; `create_order` enqueues event IDs to `EVENTS_QUEUE` only after commit.
- **Protocol & fallback surface (`src/server.ts`, `src/events.ts`):** Advertises `io.modelcontextprotocol/events`, registers `events/subscribe`, `events/unsubscribe`, `events/poll`, `events/subscriptions/list`, resource `events://recent`, and tools `list_recent_events`, `subscribe_to_events`, `unsubscribe_from_events`, `list_event_subscriptions`, and `poll_events`.

### Commands to Run, Test & Deploy
```bash
cd step-15-events
npm install
npm run typecheck
npm run build
npm test
npx cf deploy --profile second-account
node --env-file=.dev.vars scripts/verify-live.mjs
```

## My decisions

- **Per-user `UserState` DO vs. per-company DO:** Stored event subscriptions, `delivered_events` deduplication, `pending_poll_events`, and `threshold_alerts` inside the existing per-user SQLite-backed `UserState` Durable Object (`src/user-state.ts`) rather than creating a new per-company DO class. This keeps user-scoped state simple and stays within one DO class, while the Queue consumer (`handleEventsBatch` in `src/events.ts`) queries D1 `member` for current organization members to fan out `order.created` and `sales.threshold_reached`, automatically dropping removed members at delivery time.
- **Webhook security & retry safety:** `validateWebhookUrl` enforces HTTPS-only URLs, blocks private/loopback/link-local/internal hosts, and sends with `redirect: "manual"` and a 5s timeout, signing each delivery with HMAC-SHA256 (`X-MCP-Signature`). Webhook delivery checks `canDeliverEvent` before `fetch` and records `delivered_events` only after a `2xx` response so Queue retries (`maxRetries: 3`) remain safe without duplicate deliveries.
- **Shared Render relay (`step-04-cimd-node-relay.onrender.com`):** Reused the existing Step 04 relay's dynamic `/v1/step-15/fetch` and `/v1/step-15/kdf` routes configured via Step 15 Render environment variables.

## Verification and client compatibility

### Automated Verification
- **`npm run typecheck`:** Passed (`0` errors).
- **`npm run build`:** Passed (4 MCP App widget bundles + Worker SSR bundle).
- **`npm test`:** Passed — **16/16 test files, 125/125 tests**, including `test/events.test.ts`:
  - Webhook SSRF URL validation (HTTPS-only, private/loopback/metadata IP rejection).
  - Transactional outbox insertion inside `runCreateOrder` and zero outbox rows on rollback.
  - `poll`, `push` (`notifier.resourceUpdated("events://recent")`), and HMAC-signed `webhook` delivery, retry on HTTP 502, and DLQ `failed` marking.
  - Duplicate `eventId` suppression and once-per-month `sales.threshold_reached` deduplication in `UserState`.
  - Cross-tenant isolation (`org-evt-a` vs `org-evt-b`), removed-member suppression, `io.modelcontextprotocol/events` capability advertisement, protocol methods, and `list_recent_events` fallback.

### Live Verification (`scripts/verify-live.mjs`)
- **Result:** **Passed (29/29 `[PASS]` checks across `Axora` and `Stockroom Enterprise`)**:
  - Unauthenticated `/mcp` `401` + `WWW-Authenticate` metadata check.
  - OAuth PKCE + Render relay (`/v1/step-15/fetch`, `/v1/step-15/kdf`) sign-in for both tenants.
  - Baseline tools, 4 MCP App widgets + `events://recent`, and Skills verified for both tenants.
  - Queue (`bulk_import_orders` / `get_import_status`) and Workflow (`start_sales_report` / `get_report_status` / `approve_report`) + cross-tenant isolation verified.
  - MCP Tasks (`io.modelcontextprotocol/tasks`) flat `CreateTaskResult`, `tasks/get`, `tasks/update`, `tasks/cancel`, cross-tenant isolation, and non-Tasks `resultType: "complete"` fallback verified.
  - MCP Events (`io.modelcontextprotocol/events` capability advertisement, `subscribe_to_events`, `list_recent_events`, `unsubscribe_from_events`) verified for both tenants. Note: the automated `create_order` branch inside `verify-live.mjs` skipped creating a live order because demo IDs `CUST-001`/`ENT-CUST-001` were not in the live seed; live order creation and Queue delivery were subsequently verified manually in ChatGPT (below).

### Claude & ChatGPT Client Testing
Per the [MCP extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), native `io.modelcontextprotocol/events` support is still rolling out (Claude does not natively push Events yet; ChatGPT supports webhook-only Events), so `list_recent_events` and the subscription tools provide full compatibility:

| Client | Result | Screenshot Evidence |
| --- | --- | --- |
| **Claude** | Connected to `15-events` (`https://learn-mcp-step-15.fde-hackathon-second.workers.dev/mcp`); `list_orders` rendered the Orders Table widget (`10` orders, `16` units, `$1,360.00`), and `subscribe_to_events` created both `poll` (`sub_65fd761f-884d-41ce-ad2b-13db2e83dc1f`) and `push` (`sub_ee8904a2-65e2-4db2-b0cd-b67480d5eb54`) subscriptions for `order.created`. | [`claude.png`](claude.png), [`claude1.png`](claude1.png) |
| **ChatGPT** | Connected to `15-events`; `list_recent_events` returned live `published` event `order.created` (`ORD-20261223-9e8335ad`, customer `Hina Malik`, `2026-12-23`, total `340.00`, `attempts: 1`, `eventId: evt_8b1509f9-0dff-4317-a4c7-f2c925744690`), confirming live transactional outbox + Queue delivery and `suggestedAction` guidance. | [`chatgpt.png`](chatgpt.png) |

## Reflection

- What I learned: Implementing the transactional outbox in `forTenant` alongside Cloudflare Queues cleanly decouples order writes from slow or failing webhook deliveries, while per-user `UserState` SQLite tables handle both retry deduplication and once-per-month threshold tracking without adding a new Durable Object class.
- What was hard, and how I got past it: Outbound PostgreSQL TCP port `5432` timed out from the local network during Neon migrations, and `cf d1 migrations apply` initially ran `0003_tenants.sql` before `initial.sql`; I verified Neon's HTTPS `/sql` endpoint over IPv4 for `014_events_outbox.sql` and applied `initial.sql` before running `cf d1 migrations apply` with `CI=true`.
- What I will learn next on my own: Hardening connector security, threat modeling, and least-privilege controls in Step 16.
