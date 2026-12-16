import { Client } from "pg";

const DEMO_ORG_ID = "demo-org";

async function main() {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId) {
    throw new Error("Usage: npm run db:seed -- <target_org_id>");
  }
  if (targetOrgId === DEMO_ORG_ID) {
    console.log("Target org is already demo-org; nothing to copy.");
    return;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set.");
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => {
    console.error("Neon seed client error:", error.message);
  });

  await client.connect();
  try {
    // Under FORCE ROW LEVEL SECURITY, read demo-org rows with app.tenant_id = demo-org,
    // then insert into targetOrgId with app.tenant_id = targetOrgId.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);

    const customers = (
      await client.query(
        "SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1",
        [DEMO_ORG_ID],
      )
    ).rows;
    const categories = (
      await client.query(
        "SELECT category_id, name FROM public.categories WHERE org_id = $1",
        [DEMO_ORG_ID],
      )
    ).rows;
    const products = (
      await client.query(
        "SELECT product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $1",
        [DEMO_ORG_ID],
      )
    ).rows;
    const orders = (
      await client.query(
        "SELECT order_id, customer_id, order_date FROM public.orders WHERE org_id = $1",
        [DEMO_ORG_ID],
      )
    ).rows;
    const orderItems = (
      await client.query(
        "SELECT order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1",
        [DEMO_ORG_ID],
      )
    ).rows;

    await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);

    for (const c of customers) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, c.customer_id, c.name, c.email, c.city],
      );
    }
    for (const cat of categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, cat.category_id, cat.name],
      );
    }
    for (const p of products) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [targetOrgId, p.product_id, p.category_id, p.name, p.catalog_price],
      );
    }
    for (const o of orders) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, o.order_id, o.customer_id, o.order_date],
      );
    }
    for (const oi of orderItems) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [targetOrgId, oi.order_id, oi.line_no, oi.product_id, oi.quantity, oi.unit_price],
      );
    }

    await client.query("COMMIT");
    console.log(`Seeded normalized sales data for org: ${targetOrgId}`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Seed failed");
  process.exitCode = 1;
});
