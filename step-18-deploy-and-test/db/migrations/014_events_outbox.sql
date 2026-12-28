-- Step 15: Transactional outbox for MCP Events (order.created, sales.threshold_reached).
CREATE TABLE IF NOT EXISTS public.event_outbox (
  event_id text NOT NULL PRIMARY KEY,
  org_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE INDEX IF NOT EXISTS event_outbox_org_created_idx
  ON public.event_outbox (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS event_outbox_status_created_idx
  ON public.event_outbox (status, created_at ASC);

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.event_outbox;
CREATE POLICY tenant_isolation ON public.event_outbox
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.event_outbox TO mcp_connector;
REVOKE TRUNCATE ON TABLE public.event_outbox FROM PUBLIC, mcp_connector, CURRENT_USER;
