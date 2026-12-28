-- Step 08: Enable pgvector, add tenant-scoped policy_documents & policy_passages
-- with vector(1024), add product descriptions + description_embedding, HNSW indexes,
-- and forced Row-Level Security.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no >= 1),
  content text NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line_no),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description text;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

UPDATE public.products
SET description = CASE
  WHEN name ILIKE '%cold%' OR name ILIKE '%telemetry%' OR name ILIKE '%vaccine%'
    THEN name || ': insulated cold-chain monitoring and temperature-controlled storage unit for vaccines and perishables.'
  WHEN name ILIKE '%scanner%' OR name ILIKE '%pos%'
    THEN name || ': retail checkout barcode scanner and point-of-sale counter hardware.'
  WHEN name ILIKE '%rfid%' OR name ILIKE '%gate%' OR name ILIKE '%shelf%'
    THEN name || ': warehouse inventory tracking and smart shelving equipment for stockrooms.'
  ELSE name || ': commercial stockroom supply item sold to wholesale and retail accounts.'
END
WHERE description IS NULL;

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.policy_documents,
  public.policy_passages
TO mcp_connector;

REVOKE TRUNCATE ON TABLE
  public.policy_documents,
  public.policy_passages
FROM PUBLIC, mcp_connector, CURRENT_USER;
