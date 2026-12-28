-- Step 10: Per-company playbook settings stored in Neon with forced Row-Level Security.
CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id text NOT NULL PRIMARY KEY,
  sales_targets text NOT NULL CHECK (char_length(sales_targets) BETWEEN 1 AND 500),
  product_terms text NOT NULL CHECK (char_length(product_terms) BETWEEN 1 AND 500),
  sign_off_steps text NOT NULL CHECK (char_length(sign_off_steps) BETWEEN 1 AND 500),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_playbooks TO mcp_connector;
REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, mcp_connector, CURRENT_USER;
