Live server: <PENDING — deploy learn-mcp-step-05 in Prompt 7>

# Step 05 notes: Relational Databases and Normal Forms with Neon

## Initialization (copied from Step 04)

- Copied Step 04 Worker code into `step-05-relational-databases/` as `learn-mcp-step-05`, keeping Better Auth (`DB` D1) and the Worker-side CIMD client (`src/cimd-client.ts`, `src/relay-nonce.ts`, `src/oauth-pages.ts`).
- Did **not** copy `step-04-auth/cimd-node-service/`; the Render Free CIMD relay remains a single shared service across steps.
- Installed `pg` and `@types/pg`, added `DATABASE_URL` to `src/env.d.ts` and `.dev.vars.example`, implemented `src/db.ts` (`createNeonClient` with an attached `error` listener on every `Client`, plus `withNeonClient`), and added `scripts/migrate-db.mjs` (`npm run db:migrate`) for numbered SQL migrations in `db/migrations/`.
- Verified locally (`2026-12-15`): `npm run typecheck` passed and `npm test` passed **108/108** across 5 test files (including `test/db.test.ts`).
- **Future integration requirement:** Before deploying `learn-mcp-step-05` for Claude/ChatGPT OAuth testing, add dedicated Step 05 routing + HMAC/nonce-store credentials on the shared Render Free relay (`step-04-cimd-node-relay`) so Step 05's Worker, D1 (`learn-mcp-step-05-auth`), nonce endpoint, and secrets stay independent from Step 04.

## Normalization walkthrough (1NF -> 2NF -> 3NF)

1. **Unnormalized staging (`001_staging_flat_sales.sql` -> `staging.flat_sales`, 20 rows, total `6135.00`):**
   - Repeats customer and product details on every order line, causing an update anomaly (`ayesha@bazaar.pk` had both `Lahore` and `Karachi`), an insert anomaly (`order_ref` `NOT NULL` blocks adding standalone customers/products), and a delete anomaly (deleting `ORD-2026-019` erases the only record of `Cold-Chain Thermometer` and `Safety & Cold Chain`).
2. **First Normal Form (`002_1nf_sales_lines.sql` -> `staging.sales_1nf`, 22 rows, total `6135.00`):**
   - **Rule:** Every cell holds one atomic value; no repeating groups.
   - **Columns breaking 1NF:** `product_name` and `category_name` (multi-product cells on `ORD-2026-005` and `ORD-2026-010`). Splitting them yields 22 atomic rows with `0` comma-separated products remaining.
3. **Second Normal Form (`003_2nf_orders_and_items.sql` -> `staging.orders_2nf` [19 rows] + `staging.order_lines_2nf` [22 rows]):**
   - **Rule:** Every non-key column must depend on the whole composite key `(org_id, order_ref, line_no)`, not part of it.
   - **Columns breaking 2NF:** `order_date`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_ref)`, not `line_no`. Moving them to `orders_2nf` removes order-header duplication across lines.
4. **Third Normal Form (`004_3nf_normalized_sales.sql` -> `public.customers` [6], `categories` [5], `products` [7], `orders` [19], `order_items` [22], total `6135.00`):**
   - **Rule:** No non-key column may depend on another non-key column (eliminate transitive dependencies).
   - **Columns breaking 3NF:** `customer_name`/`customer_city` depended on `customer_email` in `orders_2nf`, and `category_name` depended on `product_name` in `order_lines_2nf`.
   - **Copy on purpose (`order_items.unit_price`):** Kept deliberately on each order line so historical invoices preserve the sale price at order time even when `products.catalog_price` changes later.
   - **Tenant isolation in keys:** Every table carries `org_id` in its primary key and every foreign key (`(org_id, customer_id)`, `(org_id, category_id)`, `(org_id, product_id)`, `(org_id, order_id)`), preventing cross-tenant references at the database layer.
   - **Seeding:** Migrations populate `org_id = 'demo-org'`; `npm run db:seed -- <org_id>` copies the normalized dataset into an authenticated user's organization.

```mermaid
erDiagram
  customers {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }
  categories {
    text org_id PK
    text category_id PK
    text name
  }
  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name
    numeric catalog_price
  }
  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
  }
  order_items {
    text org_id PK
    text order_id PK,FK
    integer line_no PK
    text product_id FK
    integer quantity
    numeric unit_price
  }

  customers ||--o{ orders : places
  categories ||--o{ products : groups
  orders ||--|{ order_items : contains
  products ||--o{ order_items : "sold in"
```

## Reflection

- What I learned: <PENDING>
- What was hard and how I got past it: <PENDING>
- What I will learn next on my own: <PENDING>
