import { env } from "cloudflare:workers";
import { createAuth, getMcpResource } from "../src/auth";

export interface TestIdentity {
  sub: string;
  orgId: string;
}

export async function signTestAccessToken(identity: TestIdentity): Promise<string> {
  const auth = createAuth(env);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: identity.sub,
        orgId: identity.orgId,
        azp: "step-04-test-client",
        scope: "notes:read notes:write",
        aud: getMcpResource(env),
      },
    },
  });

  return token;
}
