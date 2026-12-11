import { betterAuth } from 'better-auth';
import { jwt } from 'better-auth/plugins';
import { organization } from 'better-auth/plugins';
import { mcp } from '@better-auth/mcp';
import { cimd } from '@better-auth/cimd';

// Use a simple in-memory database for schema generation
export default betterAuth({
  database: {
    provider: 'sqlite',
    url: ':memory:',
  } as any,
  baseURL: 'http://localhost:8787',
  secret: 'placeholder-secret-for-generation-only',
  trustedOrigins: ['http://localhost:8787'],
  plugins: [
    jwt({
      disableSettingJwtHeader: true,
    }),
    organization({
      creatorRole: 'admin',
      allowUserToCreateOrganization: true,
    }),
    mcp({
      resource: 'http://localhost:8787/mcp',
    }),
    cimd({
      fetchClientMetadataResource: async () => {
        throw new Error('CIMD disabled');
      },
      metadataProfile: 'mcp-2026-07-28',
    }),
  ],
});
