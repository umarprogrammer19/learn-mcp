CREATE TABLE IF NOT EXISTS "user" ("id" text NOT NULL PRIMARY KEY, "name" text NOT NULL, "email" text NOT NULL, "emailVerified" integer NOT NULL, "image" text, "createdAt" date NOT NULL, "updatedAt" date NOT NULL);

CREATE TABLE IF NOT EXISTS "session" ("id" text NOT NULL PRIMARY KEY, "expiresAt" date NOT NULL, "token" text NOT NULL, "createdAt" date NOT NULL, "updatedAt" date NOT NULL, "ipAddress" text, "userAgent" text, "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE, "activeOrganizationId" text);

CREATE TABLE IF NOT EXISTS "account" ("id" text NOT NULL PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL, "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date NOT NULL, "updatedAt" date NOT NULL);

CREATE TABLE IF NOT EXISTS "verification" ("id" text NOT NULL PRIMARY KEY, "identifier" text NOT NULL, "value" text NOT NULL, "expiresAt" date NOT NULL, "createdAt" date NOT NULL, "updatedAt" date NOT NULL);

CREATE TABLE IF NOT EXISTS "jwks" ("id" text NOT NULL PRIMARY KEY, "publicKey" text NOT NULL, "privateKey" text NOT NULL, "createdAt" date NOT NULL, "expiresAt" date, "alg" text, "crv" text);

CREATE TABLE IF NOT EXISTS "organization" ("id" text NOT NULL PRIMARY KEY, "name" text NOT NULL, "slug" text NOT NULL, "logo" text, "createdAt" date NOT NULL, "metadata" text);

CREATE TABLE IF NOT EXISTS "member" ("id" text NOT NULL PRIMARY KEY, "organizationId" text NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE, "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE, "role" text NOT NULL, "createdAt" date NOT NULL);

CREATE TABLE IF NOT EXISTS "invitation" ("id" text NOT NULL PRIMARY KEY, "organizationId" text NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE, "email" text NOT NULL, "role" text, "status" text NOT NULL, "expiresAt" date NOT NULL, "createdAt" date NOT NULL, "inviterId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE);

CREATE TABLE IF NOT EXISTS "oauthClient" ("id" text NOT NULL PRIMARY KEY, "clientId" text NOT NULL, "clientSecret" text, "clientDiscoveryId" text, "disabled" integer, "skipConsent" integer, "enableEndSession" integer, "subjectType" text, "scopes" text, "clientCredentialsScopes" text, "userId" text REFERENCES "user" ("id") ON DELETE CASCADE, "createdAt" date, "updatedAt" date, "name" text, "uri" text, "icon" text, "contacts" text, "tos" text, "policy" text, "softwareId" text, "softwareVersion" text, "softwareStatement" text, "redirectUris" text NOT NULL, "postLogoutRedirectUris" text, "backchannelLogoutUri" text, "backchannelLogoutSessionRequired" integer, "tokenEndpointAuthMethod" text, "applicationType" text, "jwks" text, "jwksUri" text, "grantTypes" text, "responseTypes" text, "requirePKCE" integer, "dpopBoundAccessTokens" integer, "referenceId" text, "metadata" text);

CREATE TABLE IF NOT EXISTS "oauthResource" ("id" text NOT NULL PRIMARY KEY, "identifier" text NOT NULL, "name" text NOT NULL, "accessTokenTtl" integer, "refreshTokenTtl" integer, "signingAlgorithm" text, "signingKeyId" text, "allowedScopes" text, "customClaims" text, "dpopBoundAccessTokensRequired" integer, "disabled" integer, "createdAt" date, "updatedAt" date, "policyVersion" integer, "metadata" text);

CREATE TABLE IF NOT EXISTS "oauthClientResource" ("id" text NOT NULL PRIMARY KEY, "clientId" text NOT NULL REFERENCES "oauthClient" ("clientId") ON DELETE CASCADE, "resourceId" text NOT NULL REFERENCES "oauthResource" ("identifier") ON DELETE CASCADE, "metadata" text, "createdAt" date);

CREATE TABLE IF NOT EXISTS "oauthRefreshToken" ("id" text NOT NULL PRIMARY KEY, "token" text NOT NULL, "clientId" text NOT NULL REFERENCES "oauthClient" ("clientId") ON DELETE CASCADE, "sessionId" text REFERENCES "session" ("id") ON DELETE SET NULL, "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "expiresAt" date NOT NULL, "createdAt" date NOT NULL, "revoked" date, "rotatedAt" date, "rotationReplayResponse" text, "rotationReplayExpiresAt" date, "authTime" date, "confirmation" text, "scopes" text NOT NULL);

CREATE TABLE IF NOT EXISTS "oauthAccessToken" ("id" text NOT NULL PRIMARY KEY, "token" text NOT NULL, "clientId" text NOT NULL REFERENCES "oauthClient" ("clientId") ON DELETE CASCADE, "sessionId" text REFERENCES "session" ("id") ON DELETE SET NULL, "userId" text REFERENCES "user" ("id") ON DELETE CASCADE, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "refreshId" text REFERENCES "oauthRefreshToken" ("id") ON DELETE CASCADE, "expiresAt" date NOT NULL, "createdAt" date NOT NULL, "revoked" date, "confirmation" text, "scopes" text NOT NULL);

CREATE TABLE IF NOT EXISTS "oauthConsent" ("id" text NOT NULL PRIMARY KEY, "clientId" text NOT NULL REFERENCES "oauthClient" ("clientId") ON DELETE CASCADE, "userId" text REFERENCES "user" ("id") ON DELETE CASCADE, "referenceId" text, "resources" text, "requestedUserInfoClaims" text, "scopes" text NOT NULL, "createdAt" date NOT NULL, "updatedAt" date NOT NULL);

CREATE TABLE IF NOT EXISTS "oauthClientAssertion" ("id" text NOT NULL PRIMARY KEY, "expiresAt" date NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS "user_email_uidx" ON "user" ("email");

CREATE UNIQUE INDEX IF NOT EXISTS "session_token_uidx" ON "session" ("token");

CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");

CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");

CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

CREATE UNIQUE INDEX IF NOT EXISTS "organization_slug_uidx" ON "organization" ("slug");

CREATE INDEX IF NOT EXISTS "member_organizationId_idx" ON "member" ("organizationId");

CREATE INDEX IF NOT EXISTS "member_userId_idx" ON "member" ("userId");

CREATE INDEX IF NOT EXISTS "invitation_organizationId_idx" ON "invitation" ("organizationId");

CREATE INDEX IF NOT EXISTS "invitation_email_idx" ON "invitation" ("email");

CREATE INDEX IF NOT EXISTS "oauthClient_userId_idx" ON "oauthClient" ("userId");

CREATE UNIQUE INDEX IF NOT EXISTS "oauthClient_clientId_uidx" ON "oauthClient" ("clientId");

CREATE UNIQUE INDEX IF NOT EXISTS "oauthResource_identifier_uidx" ON "oauthResource" ("identifier");

CREATE INDEX IF NOT EXISTS "oauthClientResource_clientId_idx" ON "oauthClientResource" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthClientResource_resourceId_idx" ON "oauthClientResource" ("resourceId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_clientId_idx" ON "oauthRefreshToken" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_sessionId_idx" ON "oauthRefreshToken" ("sessionId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_userId_idx" ON "oauthRefreshToken" ("userId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_authorizationCodeId_idx" ON "oauthRefreshToken" ("authorizationCodeId");

CREATE UNIQUE INDEX IF NOT EXISTS "oauthRefreshToken_token_uidx" ON "oauthRefreshToken" ("token");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_clientId_idx" ON "oauthAccessToken" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_sessionId_idx" ON "oauthAccessToken" ("sessionId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_userId_idx" ON "oauthAccessToken" ("userId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_authorizationCodeId_idx" ON "oauthAccessToken" ("authorizationCodeId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_refreshId_idx" ON "oauthAccessToken" ("refreshId");

CREATE UNIQUE INDEX IF NOT EXISTS "oauthAccessToken_token_uidx" ON "oauthAccessToken" ("token");

CREATE INDEX IF NOT EXISTS "oauthConsent_clientId_idx" ON "oauthConsent" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthConsent_userId_idx" ON "oauthConsent" ("userId");

CREATE UNIQUE INDEX IF NOT EXISTS "oauthClientResource_clientId_resourceId_uidx" ON "oauthClientResource" ("clientId", "resourceId");
