-- Step 07: Per-company settings stored in Neon with forced Row-Level Security.
CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id text NOT NULL PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start integer NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold numeric(12, 2) NOT NULL DEFAULT 10000.00 CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO mcp_connector;
REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, mcp_connector, CURRENT_USER;
