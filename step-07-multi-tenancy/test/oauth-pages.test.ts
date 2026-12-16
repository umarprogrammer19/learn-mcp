import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import {
  renderOAuthConsentPage,
  renderOAuthLoginPage,
} from "../src/oauth-pages";

const origin = "http://localhost:8787";

describe("OAuth application pages", () => {
  it("offers local test-account creation only in development", async () => {
    const request = new Request(`${origin}/login`);
    const localPage = renderOAuthLoginPage(request, true);
    const productionPage = renderOAuthLoginPage(request, false);

    expect(localPage.status).toBe(200);
    expect(await localPage.text()).toContain(
      '<nav><button id="mode" type="button">Create a local test account</button></nav>',
    );
    expect(productionPage.status).toBe(200);
    expect(await productionPage.text()).not.toContain('<nav><button id="mode"');
  });

  it("rejects account creation through Better Auth outside development", async () => {
    const productionEnv = Object.create(env) as Cloudflare.Env;
    Object.defineProperty(productionEnv, "ENVIRONMENT", { value: "production" });
    const password = crypto.randomUUID() + crypto.randomUUID();
    const response = await createAuth(productionEnv).handler(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({
          name: "Production Signup Test",
          email: `step04-${crypto.randomUUID()}@example.invalid`,
          password,
        }),
      }),
    );

    expect(response.status).toBe(400);
    const result = (await response.json()) as { code?: string };
    expect(result.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
  });

  it("preserves only signed OAuth parameters and escapes them in the login page", async () => {
    const request = new Request(
      `${origin}/login?client_id=%3Cscript%3E&ba_param=client_id&sig=signature&ignored=attacker-value`,
    );
    const response = renderOAuthLoginPage(request, true);
    const html = await response.text();

    expect(response.status).toBe(200);
    const formAttribute = html.match(/data-oauth-query="([^"]*)"/)?.[1];
    if (!formAttribute) throw new Error("Login form did not preserve the OAuth query.");
    expect(formAttribute).toContain("%3Cscript%3E");
    expect(formAttribute).not.toContain("<script>");
    expect(html).not.toContain("ignored=attacker-value");
  });

  it("rejects consent requests without a valid signed OAuth query", async () => {
    const request = new Request(
      `${origin}/consent?client_id=local-client&ba_param=client_id&sig=invalid`,
    );
    const response = await renderOAuthConsentPage(request, env, createAuth(env));

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("authorization request is invalid or expired");
  });

  it("rejects non-GET requests to the login and consent pages", async () => {
    const login = renderOAuthLoginPage(
      new Request(`${origin}/login`, { method: "POST" }),
      true,
    );
    const consent = await renderOAuthConsentPage(
      new Request(`${origin}/consent`, { method: "POST" }),
      env,
      createAuth(env),
    );

    expect(login.status).toBe(405);
    expect(consent.status).toBe(405);
  });
});
