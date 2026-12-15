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
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       SELECT $1, category_id, name
       FROM public.categories WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       SELECT $1, product_id, category_id, name, catalog_price
       FROM public.products WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
       SELECT $1, order_id, customer_id, order_date
       FROM public.orders WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price
       FROM public.order_items WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID],
    );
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
