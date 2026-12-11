import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd, type CimdOptions } from "@better-auth/cimd";
import type { BetterAuthOptions } from "better-auth";

export interface IntegrationAuthConfig {
  baseURL: string;
  fetchClientMetadataResource: CimdOptions["fetchClientMetadataResource"];
}

export async function createTypedIntegrationAuth(config: IntegrationAuthConfig) {
  const sqlite = new DatabaseSync(":memory:");
  const resource = `${config.baseURL}/mcp`;

  const options: BetterAuthOptions = {
    database: sqlite,
    baseURL: config.baseURL,
    secret: "isolated-cimd-integration-secret-long-enough-for-better-auth",
    trustedOrigins: [config.baseURL],
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          expirationTime: "15m",
          issuer: config.baseURL,
          audience: resource,
          definePayload: async ({ user }) => ({ sub: user.id }),
        },
      }),
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: true,
      }),
      mcp({
        resource,
        loginPage: "/login",
        consentPage: "/consent",
      }),
      cimd({
        metadataProfile: "mcp-2026-07-28",
        metadataStaleIfError: "24h",
        fetchClientMetadataResource: config.fetchClientMetadataResource,
        isMetadataDocumentUrlAllowed: (clientIdUrl) => {
          const host = new URL(clientIdUrl).hostname;
          return host === "claude.ai" || host === "chatgpt.com";
        },
      }),
    ],
  };

  const { runMigrations } = await getMigrations(options);
  await runMigrations();

  const auth = betterAuth(options);
  return { auth, sqlite, resource };
}
