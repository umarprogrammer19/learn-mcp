declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_URL: string;
    BETTER_AUTH_SECRET: string;
    REQUEST_STATE_SECRET?: string;
    MIGRATION_SECRET?: string;
    CIMD_RELAY_HMAC_SECRET: string;
    RELAY_NONCE_STORE_SECRET: string;
    PASSWORD_KDF_URL?: string;
    PASSWORD_KDF_HMAC_SECRET?: string;
    DATABASE_URL?: string;
    SHARED_DATABASE_URL?: string;
    ENTERPRISE_DATABASE_URL?: string;
    HYPERDRIVE?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    DB_SCHEMA_TMP: D1Database;
  }
}

declare module "*.html?raw" {
  const html: string;
  export default html;
}

declare module "*.md?raw" {
  const markdown: string;
  export default markdown;
}
