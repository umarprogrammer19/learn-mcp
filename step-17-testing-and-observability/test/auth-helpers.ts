import { env } from "cloudflare:workers";
import { createAuth, getMcpResource } from "../src/auth";
import { OAUTH_SUPPORTED_SCOPES } from "../src/security";

export interface TestIdentity {
  sub: string;
  orgId: string;
  scope?: string;
  aud?: string;
  iss?: string;
  exp?: number | null;
}

export async function signTestAccessToken(identity: TestIdentity): Promise<string> {
  const auth = createAuth(env);
  const payload: Record<string, unknown> = {
    sub: identity.sub,
    orgId: identity.orgId,
    azp: "step-07-test-client",
    scope: identity.scope ?? OAUTH_SUPPORTED_SCOPES.join(" "),
    aud: identity.aud ?? getMcpResource(env),
  };
  if (identity.iss !== undefined) {
    payload.iss = identity.iss;
  }
  if (identity.exp !== undefined && identity.exp !== null) {
    payload.exp = identity.exp;
  }
  const { token } = await auth.api.signJWT({
    body: { payload },
  });

  return token;
}
