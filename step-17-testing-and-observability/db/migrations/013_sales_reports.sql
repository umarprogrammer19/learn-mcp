-- Step 13: Tenant-scoped durable sales reports for Cloudflare Workflows.
CREATE TABLE IF NOT EXISTS public.reports (
  run_id text PRIMARY KEY,
  org_id text NOT NULL,
  starter_user_id text NOT NULL,
  approver_user_id text,
  report_year integer NOT NULL CHECK (report_year >= 2000 AND report_year <= 2100),
  status text NOT NULL CHECK (
    status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed', 'timed_out')
  ),
  current_step text NOT NULL,
  summary_json jsonb,
  refusal_reason text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE INDEX IF NOT EXISTS reports_org_created_idx
  ON public.reports (org_id, created_at DESC);

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.reports;
CREATE POLICY tenant_isolation ON public.reports
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON TABLE public.reports TO mcp_connector;

REVOKE TRUNCATE ON TABLE public.reports FROM PUBLIC, mcp_connector, CURRENT_USER;
