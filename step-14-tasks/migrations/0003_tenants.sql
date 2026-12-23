-- Step 07: D1 tenant registry mapping each organization to its isolation tier
-- and allowlisted Hyperdrive binding.
CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" text NOT NULL CHECK ("tier" IN ('shared', 'enterprise')),
  "database_binding" text NOT NULL CHECK ("database_binding" IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "status" text NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'suspended', 'closed')),
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL,
  CHECK (
    ("tier" = 'shared' AND "database_binding" = 'HYPERDRIVE')
    OR ("tier" = 'enterprise' AND "database_binding" = 'HYPERDRIVE_ENTERPRISE')
  )
);

CREATE INDEX IF NOT EXISTS "tenants_status_tier_idx"
  ON "tenants" ("status", "tier");

CREATE INDEX IF NOT EXISTS "tenants_database_binding_idx"
  ON "tenants" ("database_binding");

-- Register Axora as the initial shared-tier tenant if its organization row is present.
INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at")
SELECT
  '6734d548-1ba1-4abd-9ee6-4875f2e925db',
  'shared',
  'HYPERDRIVE',
  'active',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE EXISTS (
  SELECT 1 FROM "organization" WHERE "id" = '6734d548-1ba1-4abd-9ee6-4875f2e925db'
);
