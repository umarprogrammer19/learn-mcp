import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { getAuthBaseURL, type createAuth } from "./auth";

type ReturnTypeCreateAuth = ReturnType<typeof createAuth>;

const pageHeaders = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function signedOAuthQuery(params: URLSearchParams): string | null {
  if (!params.has("sig")) return null;

  const signedNames = new Set(params.getAll("ba_param"));
  if (signedNames.size === 0) return null;
  signedNames.add("sig");
  signedNames.add("ba_param");

  const signedParams = new URLSearchParams();
  for (const [key, value] of params) {
    if (signedNames.has(key)) signedParams.append(key, value);
  }
  return signedParams.toString();
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: pageHeaders });
}

function errorPage(message: string, status: number): Response {
  return htmlResponse(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign-in request unavailable</title><main><h1>Sign-in request unavailable</h1><p>${escapeHtml(message)}</p></main></html>`,
    status,
  );
}

export function renderOAuthLoginPage(request: Request, allowSignUp: boolean): Response {
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
  const oauthQuery = signedOAuthQuery(new URL(request.url).searchParams);
  if (new URL(request.url).searchParams.has("sig") && !oauthQuery) {
    return errorPage("The authorization request is missing its signed parameters.", 400);
  }

  return htmlResponse(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign in</title>
<style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:10vh auto;padding:0 1rem;color:#17202a}label{display:block;margin:1rem 0 .35rem}input{box-sizing:border-box;width:100%;padding:.65rem}button{margin-top:1rem;padding:.65rem 1rem}#error{color:#a00}nav{margin-top:1rem}</style></head>
<body><main><h1 id="heading">Sign in</h1><p>Sign in to continue to the requested MCP connection.</p>
<form id="auth-form" data-oauth-query="${escapeHtml(oauthQuery ?? "")}">
<input id="name" name="name" autocomplete="name" aria-label="Name" hidden>
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="12" required>
<p id="error" role="alert" hidden></p><button id="submit" type="submit">Sign in</button></form>
${allowSignUp ? '<nav><button id="mode" type="button">Create a local test account</button></nav>' : ""}
</main>
<script>
const form=document.querySelector("#auth-form");
const modeButton=document.querySelector("#mode");
let creating=false;
if(modeButton)modeButton.addEventListener("click",()=>{creating=!creating;document.querySelector("#heading").textContent=creating?"Create local account":"Sign in";document.querySelector("#submit").textContent=creating?"Create account":"Sign in";document.querySelector("#name").hidden=!creating;document.querySelector("#name").required=creating;document.querySelector("#password").autocomplete=creating?"new-password":"current-password";modeButton.textContent=creating?"Use an existing account":"Create a local test account";document.querySelector("#error").hidden=true;});
form.addEventListener("submit",async event=>{event.preventDefault();const error=document.querySelector("#error");error.hidden=true;const values=new FormData(form);const body={email:values.get("email"),password:values.get("password")};if(creating)body.name=values.get("name");if(form.dataset.oauthQuery)body.oauth_query=form.dataset.oauthQuery;try{const response=await fetch("/api/auth/"+(creating?"sign-up/email":"sign-in/email"),{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});const result=await response.json();if(!response.ok){error.textContent=result.message||result.error_description||"Sign-in failed. Check your details and try again.";error.hidden=false;return;}if(typeof result.url==="string"){location.assign(result.url);return;}location.reload();}catch{error.textContent="The sign-in request could not be completed. Please try again.";error.hidden=false;}});
</script></body></html>`);
}

export async function renderOAuthConsentPage(
  request: Request,
  env: Cloudflare.Env,
  auth: ReturnTypeCreateAuth,
): Promise<Response> {
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
  const url = new URL(request.url);
  const oauthQuery = signedOAuthQuery(url.searchParams);
  if (!oauthQuery || !(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))) {
    return errorPage("The authorization request is invalid or expired. Restart the connection flow.", 400);
  }

  const query = new URLSearchParams(oauthQuery);
  const clientId = query.get("client_id");
  if (!clientId) return errorPage("The authorization request has no client identifier.", 400);

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    const loginUrl = new URL("/login", getAuthBaseURL(env));
    loginUrl.search = oauthQuery;
    return Response.redirect(loginUrl.toString(), 302);
  }

  let client: Awaited<ReturnType<typeof auth.api.getOAuthClientPublic>>;
  try {
    client = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
  } catch {
    return errorPage("This OAuth client is unknown or disabled.", 400);
  }

  const requestedScopes = (query.get("scope") ?? "").split(/\s+/).filter(Boolean);
  const redirectUri = query.get("redirect_uri") ?? "";
  let redirectHost = redirectUri;
  try {
    redirectHost = new URL(redirectUri).host || redirectUri;
  } catch {
    redirectHost = redirectUri;
  }
  const clientName = client.client_name || clientId;

  return htmlResponse(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Approve connection</title>
<style>body{font:16px system-ui,sans-serif;max-width:34rem;margin:10vh auto;padding:0 1rem;color:#17202a}button{padding:.65rem 1rem;margin:1rem .5rem 0 0}#error{color:#a00}</style></head>
<body><main><h1>Approve connection</h1>
<p><strong>${escapeHtml(clientName)}</strong> is requesting access. The client name is supplied by the OAuth client and is not independently verified.</p>
<p>Client identifier: <code>${escapeHtml(clientId)}</code></p>
<p>Redirect destination: <code>${escapeHtml(redirectHost)}</code></p>
<p>Requested scopes: ${requestedScopes.length ? requestedScopes.map(escapeHtml).join(", ") : "No named scopes"}</p>
<p>Approving grants this client the scopes shown above for this account. You can revoke the connection later.</p>
<form id="consent-form" data-oauth-query="${escapeHtml(oauthQuery)}">
<p id="error" role="alert" hidden></p>
<button type="submit" name="accept" value="true">Approve</button>
<button type="submit" name="accept" value="false">Decline</button>
</form></main>
<script>
document.querySelector("#consent-form").addEventListener("submit",async event=>{event.preventDefault();const error=document.querySelector("#error");error.hidden=true;const button=event.submitter;const body={accept:button.value==="true",oauth_query:event.currentTarget.dataset.oauthQuery};try{const response=await fetch("/api/auth/oauth2/consent",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});const result=await response.json();if(!response.ok||typeof result.url!=="string"){error.textContent=result.error_description||result.message||"The approval could not be processed.";error.hidden=false;return;}location.assign(result.url);}catch{error.textContent="The approval request could not be completed. Please try again.";error.hidden=false;}});
</script></body></html>`);
}
