import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

export async function createIntegrationHarness({
  fetchClientMetadataResource,
  baseURL = "http://127.0.0.1:3015",
}) {
  if (typeof fetchClientMetadataResource !== "function") {
    throw new TypeError("fetchClientMetadataResource is required");
  }

  const sqlite = new DatabaseSync(":memory:");
  const resource = `${baseURL}/mcp`;
  const options = {
    database: sqlite,
    baseURL,
    secret: "isolated-cimd-integration-secret-long-enough-for-better-auth",
    trustedOrigins: [baseURL],
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          expirationTime: "15m",
          issuer: baseURL,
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
        fetchClientMetadataResource,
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
  const context = await auth.$context;
  return { auth, context, sqlite, resource, baseURL };
}
