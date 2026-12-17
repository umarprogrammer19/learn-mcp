CREATE TABLE IF NOT EXISTS "relay_nonces" ("nonce" text NOT NULL PRIMARY KEY, "expires_at" integer NOT NULL) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS "relay_nonces_expires_at_idx" ON "relay_nonces" ("expires_at");
