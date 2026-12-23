-- Step 16 Phase 6: Structured security & tool audit log with forced RLS.
CREATE TABLE IF NOT EXISTS public.audit_logs (
  audit_id text NOT NULL PRIMARY KEY,
  org_id text NOT NULL,
  user_id text NOT NULL,
  tool_name text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'rate_limited', 'error')),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_org_created_idx
  ON public.audit_logs (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_logs_org_tool_created_idx
  ON public.audit_logs (org_id, tool_name, created_at DESC);

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.audit_logs;
CREATE POLICY tenant_isolation ON public.audit_logs
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON TABLE public.audit_logs TO mcp_connector;
REVOKE TRUNCATE ON TABLE public.audit_logs FROM PUBLIC, mcp_connector, CURRENT_USER;
