-- Step 12: Tenant-scoped bulk order imports and row-level queue status.
CREATE TABLE IF NOT EXISTS public.imports (
  import_id text PRIMARY KEY,
  org_id text NOT NULL,
  user_id text NOT NULL,
  status text NOT NULL CHECK (
    status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'failed', 'refused')
  ),
  total_rows integer NOT NULL CHECK (total_rows >= 0),
  processed_rows integer NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  failed_rows integer NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refusal_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS imports_org_created_idx
  ON public.imports (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  import_id text NOT NULL REFERENCES public.imports (import_id) ON DELETE CASCADE,
  org_id text NOT NULL,
  row_number integer NOT NULL CHECK (row_number >= 1),
  status text NOT NULL CHECK (status IN ('done', 'failed')),
  order_id text,
  error_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number)
);

CREATE INDEX IF NOT EXISTS import_row_results_status_idx
  ON public.import_row_results (org_id, import_id, status);

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;

ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.import_row_results;
CREATE POLICY tenant_isolation ON public.import_row_results
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.imports,
  public.import_row_results
TO mcp_connector;

REVOKE TRUNCATE ON TABLE
  public.imports,
  public.import_row_results
FROM PUBLIC, mcp_connector, CURRENT_USER;
