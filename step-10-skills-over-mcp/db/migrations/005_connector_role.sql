-- Step 06: Create least-privilege connector role with NOBYPASSRLS.
-- Password is NEVER hardcoded in migrations; set it separately via ALTER ROLE
-- using a secret from a git-ignored env file or Neon/local shell prompt.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector
      WITH LOGIN
      NOBYPASSRLS
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT;
  ELSE
    -- Verify existing role still satisfies NOBYPASSRLS / NOSUPERUSER without
    -- requiring superuser privileges to re-run ALTER ROLE on Neon branches.
    IF EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = 'mcp_connector' AND (rolbypassrls OR rolsuper)
    ) THEN
      RAISE EXCEPTION 'Existing mcp_connector role must not have BYPASSRLS or SUPERUSER';
    END IF;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM PUBLIC;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, mcp_connector;

GRANT USAGE ON SCHEMA public TO mcp_connector;
GRANT USAGE ON SCHEMA staging TO mcp_connector;

REVOKE ALL ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
FROM PUBLIC, mcp_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO mcp_connector;

GRANT SELECT ON TABLE staging.flat_sales TO mcp_connector;

REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
FROM mcp_connector;
