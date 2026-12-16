declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_URL: string;
    BETTER_AUTH_SECRET: string;
    MIGRATION_SECRET?: string;
    CIMD_RELAY_HMAC_SECRET: string;
    RELAY_NONCE_STORE_SECRET: string;
    DATABASE_URL?: string;
    DB_SCHEMA_TMP: D1Database;
  }
}
