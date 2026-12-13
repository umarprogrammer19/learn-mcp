# Step 04 notes

## Node HTTP parser diagnostic for the 431 investigation

- The relay explicitly configures `createServer({ maxHeaderSize: 32 * 1024 })`, a controlled increase from Node's 16 KiB default after repeated parser 431 responses. A complete Render diagnostic showed 782 observed header bytes but 21 fields against the prior 20-field limit. The relay now enforces a 32-field maximum. Node silently truncates `rawHeaders` at `server.maxHeadersCount`, so the property is set to 33 as a bounded sentinel; this lets the handler distinguish 33 fields from exactly 32 and reject the request before authentication/fetch. The Worker logs the fixed `node-header-count` stage and strips the diagnostic header. Both byte and effective field-count limits remain bounded.
- **Implemented locally, not deployed:** `createCimdService` handles Node `clientError` events caused by HTTP parser errors. For `HPE_HEADER_OVERFLOW`, it returns an empty `431` response with `x-cimd-relay-stage: node-parser` and emits the fixed event `cimd_relay_parser_error`, the allowlisted code `HPE_HEADER_OVERFLOW`, bounded numeric measurements, and an explicit completeness value.
- Parser-error responses do **not** carry `x-cimd-relay-auth: accepted`. The Worker logs `relayStage: "node-parser"` only when it receives that exact stage value, alongside the existing timestamp, correlation UUID, HTTP status, and authentication boolean. It strips both internal diagnostic headers before returning the response to Better Auth.
- The diagnostic synchronously measures only header bytes in Node's `clientError.rawPacket`, stops at the first header terminator, excludes the request line, blank-line terminator and body, and scans at most 64 KiB. It records aggregate field-line bytes, observed field-line count, and largest observed field-line size; line lengths exclude CRLF and aggregate size includes observed field-line CRLFs. Since Node defines `rawPacket` as the current parser buffer, not necessarily the complete request, measurements are `partial_lower_bound` unless a valid complete header terminator is present. Raw bytes, names, values and bodies are never retained or logged.
- Startup logs contain only the fixed `cimd_relay_http_config` event, `process.version`, and effective `http.maxHeaderSize`. A recognized stage identifies the Node parser handler; absent or unknown stages remain inconclusive. The metrics can indicate one large observed field line versus multiple smaller fields, but partial measurements cannot characterize unseen bytes.
- **Validation:** tests prove that a correctly signed request with exactly 32 fields (well below 32 KiB) reaches the authenticated handler, while 33 fields return HTTP 431 with `x-cimd-relay-stage: node-header-count` before authentication/fetch and without the trusted authentication marker. The configured Node collection cap is 33 fields to provide a one-field sentinel for the relay's effective 32-field limit. The full relay suite and strict typecheck are run for this change; no deployment is performed.

## Non-production OAuth redirect probe diagnosis

- **Private relay acceptance marker (implemented locally):** after the relay validates the timestamp, HMAC signature, nonce freshness/replay state, and capacity, it sets `x-cimd-relay-auth: accepted`. This marker is attached to every response after acceptance, including forwarded upstream statuses such as 431 and relay-generated error statuses. Any same-named upstream header is removed before the relay sets its trusted marker. Before returning a response to Better Auth, the Worker reads only this exact header, logs `relayAuthAccepted: true|false` alongside the existing timestamp, correlation UUID and status, and strips the marker from the returned response. No arbitrary response headers or bodies are logged or propagated as the marker.
- **Free verification path:** deploy the relay code through the existing Render Free service, then deploy only the isolated Worker with `cd step-04-auth && npm run deploy:nonproduction`. Start a live `wrangler tail` for `learn-mcp-step-04-cimd-test`, run exactly one remote OAuth probe, and inspect its `cimd_relay_response_received` event. A matching correlation ID plus `relayAuthAccepted: true` proves that relay application code accepted timestamp, HMAC and nonce; status 431 with `true` points to the upstream metadata response, while status 431 with `false` means no authenticated acceptance marker came back. A marker does not itself prove the metadata was valid. This avoids dependence on Render logs and adds no endpoint or secret. Never expose the marker to the OAuth client.
- **Deployment sequence for the isolated environment (not performed):** first deploy the updated relay to the existing Render Free service and wait until healthy; then run `cd step-04-auth && npm run deploy:nonproduction` to update only `learn-mcp-step-04-cimd-test`. No secret rotation or migration is needed for this marker-only change. Do not run the production `npm run deploy` script.
- **Validation:** `cd step-04-auth/cimd-node-service && npm test` passed **21/21** and `npm run typecheck` passed. `cd step-04-auth && npm test` passed **101/101** and `npm run typecheck` passed. The focused redirect-envelope tests passed **9/9** with `npm run test:relay:nonproduction:unit`. Coverage includes accepted markers, missing/invalid authentication, expired timestamp, nonce replay, upstream 431, upstream-marker spoofing, authenticated relay errors, Worker boolean logging, and marker stripping. These are local results; the relay and Worker changes have not been deployed.

- **Latest deployed probe result:** repeating the script's exact authorization parameters against the deployed isolated Worker returned **HTTP 400, `application/json`**, not a redirect envelope. Safely parsing only the standard OAuth `error` field yielded `invalid_client`; the response body and `error_description` were not printed. This is a failed CIMD/client-resolution response, not an alternate valid redirect and not evidence that the relay was reached or that HMAC verification succeeded.
- The underlying cause is not established by this response. The deployed Worker now signs a correlation ID as part of the relay HMAC request. If the running Render relay is still on the prior protocol, its signature verification would reject the new request and Better Auth could surface client resolution as `invalid_client`; this remains a hypothesis until matching Cloudflare/Render correlation events or a sanitized relay outcome confirms it. Do not treat the HTTP 400 as success or weaken the redirect validator.
- The validator now reports only non-200 status and content type (for example `HTTP 400 (application/json)`), without parsing or exposing error descriptions or response content. A focused regression test covers this actual failure response and verifies the diagnostic remains free of its private body fixture.
- The remote test was rerun after the diagnostic change and failed safely with exactly `OAuth authorization endpoint returned HTTP 400 (application/json); expected HTTP 200.` Focused tests passed **9/9** and the strict Worker typecheck passed.
- **Next command, after confirming the Render relay is running the correlated-request protocol matching the deployed Worker:** `cd step-04-auth && STEP04_NONPRODUCTION_WORKER_URL=https://learn-mcp-step-04-cimd-test.uf-firstmcp.workers.dev npm run test:relay:nonproduction`. A successful redirect result still does not prove HMAC acceptance; confirm that separately by matching the same correlation UUID in the Cloudflare Worker response event and Render accepted event.

- **CIMD relay authentication observability (implemented locally):** the Worker adapter generates a random correlation UUID per relay fetch, includes it in the relay request, and covers it with the HMAC signature. After receiving the relay response, the Worker emits a structured `cimd_relay_response_received` event containing only an ISO timestamp, correlation UUID and HTTP status. The relay emits `cimd_relay_request_accepted` only after validating the timestamp window, HMAC signature and one-use nonce, and reserving that nonce; the event contains only its ISO timestamp and the same correlation UUID. Neither event includes a URL, request header, body, nonce, signature, token, cookie, secret, or personal data. Changing the correlation ID without recomputing the signature is rejected. This changes the signed relay request format, so the isolated Worker and relay must both be updated before they can interoperate.
- Relay verification tests assert invalid signatures, expired timestamps, replayed nonces and altered correlation IDs do not emit `cimd_relay_request_accepted`. The relay test logger is injected into the test handler; production uses JSON structured lines on stdout. Worker and relay IDs can be matched without credentials by running only one non-production OAuth probe, finding its Worker `cimd_relay_response_received` line in Cloudflare logs, then finding the exact same UUID in Render's `cimd_relay_request_accepted` line. The matching relay event is the evidence that that fresh relay request passed all three authentication checks.
- **Deployment required before this verification:** these source changes are local and not deployed. Once they are available to the connected Render service's repository branch, in Render Dashboard open `step-04-cimd-node-relay`, deploy the latest commit, wait for it to become live, and confirm `/health` is healthy. Immediately afterward deploy only the isolated Worker with `cd step-04-auth && npm run deploy:nonproduction`. This uses `wrangler.nonproduction.jsonc` and the `learn-mcp-step-04-cimd-test` identity; do not use `npm run deploy`. There may be a short interval between the two deployments when the old Worker and new relay protocol do not interoperate. No deployment, secret change, migration, production-resource change or Git operation was performed here.
- **Verification after explicit deployment approval:** clear or note the current log time window; run exactly one `STEP04_NONPRODUCTION_WORKER_URL=https://learn-mcp-step-04-cimd-test.uf-firstmcp.workers.dev npm run test:relay:nonproduction`; confirm its existing constrained output says `OAuth redirect envelope validated (HTTP 200, /login)` or `/consent`; then compare the safe correlation UUID from Cloudflare's `cimd_relay_response_received` event with the `cimd_relay_request_accepted` event in Render logs. Require matching IDs and timestamps for this run. Do not copy or print any other headers, bodies, credentials, or secrets. The OAuth redirect assertion alone remains insufficient to prove relay acceptance.
- **Validation:** `cd step-04-auth/cimd-node-service && npm test` passed **18/18**, including assertions that invalid signatures, expired timestamps, replayed nonces and altered correlation IDs do not emit the relay accepted event. Relay strict typecheck passed with `npm run typecheck`; the parent Step 04 Worker strict typecheck passed with `cd step-04-auth && npm run typecheck`.

- The failing `scripts/test-nonproduction-relay.mjs` request is an OAuth authorization request to `/api/auth/oauth2/authorize`, with a CIMD `client_id`; it is not a request to an OAuth metadata-discovery endpoint. It expects the browser-style `302 Location: /login` or `/consent` response.
- In the installed `@better-auth/oauth-provider` 1.7.30 source, `handleRedirect` returns `{ redirect: true, url }` when the request is recognized as a browser Fetch request or its `Accept` header includes `application/json`. That object is serialized as an HTTP 200 JSON response. A 302-only assertion is therefore incorrect for this API-style request.
- Two probes against the deployed non-production Worker returned HTTP 200 with `application/json`, the keys `redirect` and `url`, `redirect: true`, and a same-origin destination at `/login`. Response bodies, query values, cookies and authorization data were not printed. These OAuth GET requests are not guaranteed to be side-effect-free: CIMD resolution can persist a client record in the isolated test D1. This is the expected pre-login redirect envelope, not evidence that the endpoint unexpectedly returned a generic 200.
- A later request using the corrected script's exact authorization parameters and `Accept: application/json` also returned HTTP 200 and `redirect: true`, but its `url` was root-relative rather than absolute. Resolving it against the deployed Worker origin produced that exact origin and pathname `/login`. The earlier probes logged only the resolved destination, not whether the original URL was absolute, so there is no evidence of an origin change; the new probe exposed the URL-form difference.
- The Worker source still constructs `cimd()` with `createCimdTransport`, and the non-production configuration points that transport to the Render `/v1/fetch` endpoint. The adapter has no unrestricted-fetch fallback. No Worker runtime or configuration defect was found.
- The earlier 30-second Cloudflare tail completed with zero invocations because it ran before the probes; it does not establish whether those probes invoked the Worker. The relay handler currently emits startup/shutdown messages but no per-request authentication or forwarding logs, and no Render log access was available in this session. Thus the observed redirect establishes that a valid CIMD client was resolved far enough to begin login, but it does not independently prove that this specific request made a fresh relay call and passed HMAC verification: a previously persisted or in-memory client-metadata result could be reused.
- **Implemented test correction:** `scripts/test-nonproduction-relay.mjs` sends `Accept: application/json` and validates HTTP 200, JSON content, `redirect === true`, and a redirect URL resolved against the exact deployed Worker origin. Both absolute same-origin URLs and root-relative URLs are accepted only when the resolved origin matches and the path is exactly `/login` or `/consent`; protocol-relative external origins and unexpected paths are rejected. It also rejects malformed JSON and missing fields. The validator reports only generic errors; the script logs only the status and validated path. Focused tests are in `test/nonproduction-relay.test.mjs`.
- The focused redirect-envelope suite passed **9/9**, and Step 04 strict TypeScript typecheck passed after this correction. No Worker source or Wrangler configuration changed; only the local test/validator, its tests, package test script, and these notes changed. **The deployed Worker does not need redeployment for this test-only correction.**
- This is **OAuth redirect-envelope validation**, not proof of actual HMAC relay acceptance. A correct login/consent envelope does not prove that the request made a fresh Render request; the client metadata may already be cached or persisted. Separately proving HMAC acceptance requires a correlated, redacted relay success event after signature/timestamp/nonce verification, without recording secrets, signatures, nonces, full URLs, headers, or bodies.
- **To prove relay authentication:** add narrowly scoped structured relay logging after successful HMAC/timestamp/nonce verification and after the upstream response, recording only an outcome, an approved resource category and status (never a full URL, headers, body, nonce, signature or secret). Then deploy only the isolated Render relay after approval, run the corrected Worker probe, and correlate the Worker response with the accepted relay event. No deployment, secret change, migration, production change or Git operation was performed during this investigation.

## Render Free relay preparation — 2026-12-11

- Render was selected by the user and the relay is now reported deployed. On 2026-12-11, `curl` to `https://step-04-cimd-node-relay.onrender.com/health` returned HTTP 200 and body `ok`. This verifies the public health endpoint only; it does not verify HMAC authentication or Worker connectivity.
- The Node listener now reads Render's assigned `PORT`, supports `CIMD_RELAY_HOST=0.0.0.0` for the Render public interface, and retains `127.0.0.1` as the safe local default. It rejects any other bind host. Local runs use `PORT=8788` and `CIMD_RELAY_HOST=127.0.0.1` from `.env.example`.
- Added repository-root [render.yaml](../render.yaml) for a Free Node Web Service using root directory `step-04-auth/cimd-node-service`, build command `npm ci && npm run build`, start command `npm start`, and health check `/health`. The Blueprint sets `CIMD_RELAY_HOST=0.0.0.0` and declares `CIMD_RELAY_HMAC_SECRET` as a dashboard-supplied secret (`sync: false`). Render supplies `PORT`; it is not declared as a manually configured variable. The secret must be a fresh test-only 32-byte base64url value, set manually in Render and separately in the isolated non-production Worker.
- The `/health` endpoint already existed and remains deliberately minimal: `GET /health` responds `200`, `ok`, and `Cache-Control: no-store`; it returns no secret or service internals. Added a public-bind health test.
- Security behavior remains unchanged: HMAC-SHA-256 over timestamp, nonce, method, path and body digest; 30-second timestamp window; one-use UUID nonce checks; exact HTTPS metadata/JWKS URL and method/header allowlists; manual redirect handling; official Node transport TLS/DNS validation; 4.5-second upstream timeout; bounded request and response sizes; bounded concurrent requests; and no direct-fetch fallback. The full deterministic suite, including TLS hostname mismatch, passed **18/18**; live metadata/JWKS checks passed **1/1**; strict relay typecheck passed.
- Render's official Free-plan documentation says services spin down after 15 minutes without inbound traffic and take about one minute to spin back up. A cold-start delay may exceed the MCP client's or Worker request's available time budget, so cold-start/wake-up behavior needs end-to-end verification before real client testing; do not increase or remove the relay's bounded timeouts to mask failures.
- The nonce cache is still in process memory. Render Free currently provides a single instance, but restarts/spin-downs clear replay history; timestamp checks limit replay age but do not provide durable one-use replay protection across restarts. A shared atomic nonce store or an equally strong durable replay design remains a security blocker for production use.
- **Manual Dashboard settings:** create a Web Service from this repository's `render.yaml` Blueprint; confirm service name `step-04-cimd-node-relay`, Node runtime, Free plan, the root/build/start/health settings above, and set only `CIMD_RELAY_HMAC_SECRET` as a manually supplied secret. Keep `CIMD_RELAY_HOST` at the Blueprint value `0.0.0.0`; do not manually define Render's `PORT`. After creating the service, update only an isolated non-production Worker with its public relay URL and the matching test-only secret. Do not point the production Worker at this relay.
- Added [cimd-node-service/RENDER.md](./cimd-node-service/RENDER.md) with Dashboard settings, environment-variable names, and deployment boundaries. No production Worker, D1, KV, secrets, or Git state was changed.

## Isolated non-production Worker relay preparation — 2026-12-11

- Inspected [src/auth.ts](./src/auth.ts), [worker-client.ts](./cimd-node-service/src/worker-client.ts), [src/env.d.ts](./src/env.d.ts), and [worker-configuration.d.ts](./worker-configuration.d.ts). The actual Worker reads `CIMD_RELAY_URL` and `CIMD_RELAY_HMAC_SECRET`. The adapter requires the full HTTPS endpoint path `/v1/fetch`, so the test config uses `https://step-04-cimd-node-relay.onrender.com/v1/fetch`, not only the public base URL. It signs each request with HMAC-SHA-256 and a timestamp and UUID nonce, validates exact Claude/ChatGPT metadata and JWKS URL allowlists, uses `redirect: "manual"`, and throws if relay config is missing. No ordinary direct-fetch fallback exists.
- Added [wrangler.nonproduction.jsonc](./wrangler.nonproduction.jsonc), named `learn-mcp-step-04-cimd-test`. The three intended isolated bindings and verified IDs are `DB` → `learn-mcp-step-04-cimd-test-auth` (`90098e25-9dc5-42fa-b211-dc51986fcbc7`), `DB_SCHEMA_TMP` → `learn-mcp-step-04-cimd-test-auth-schema-tmp` (`88f37ba4-96ee-4f32-91b7-9d72c6abf4d6`), and `NOTES` → `learn-mcp-step-04-cimd-test-notes` (`dff38174c1b84fc287e0e72fe11bf66d`).
- The Render relay's `CIMD_RELAY_HMAC_SECRET` and the non-production Worker `CIMD_RELAY_HMAC_SECRET` are intended to contain the same fresh, test-only secret. Neither value has been read, displayed, copied, or compared. The Worker secret is not currently provisioned; successful execution of the authenticated Worker relay test after both settings are made will verify operational agreement without printing either value.
- Added `scripts/test-nonproduction-relay.mjs` and `npm run test:relay:nonproduction`. Once the separate Worker exists and is configured, this sends a Claude OAuth authorization-discovery request through the actual Worker. It passes only when the Worker returns an HTTP 302 to its own `/login` or `/consent` path, distinguishing successful metadata discovery from an OAuth error redirect. A bad/missing Worker-to-relay HMAC is rejected. Output contains only status/path, not response body, headers, or secrets. This command has not been run because the non-production Worker and its secrets are not yet provisioned.
- **Resource provisioning:** the user reports these three isolated Cloudflare resources were created successfully. Wrangler's automatic config update also inserted the test D1 and KV bindings into production [wrangler.jsonc](./wrangler.jsonc). Those three test-only entries were removed; the production config now retains only the original `DB` and `NOTES` resources. No production resource itself was modified. Do not repeat the create commands.

- **Migration commands (confirmed, not executed):** from `step-04-auth/`, after verifying the IDs above in `wrangler.nonproduction.jsonc`, initialize only the two isolated test D1 databases:

  ```sh
  npm exec wrangler -- d1 execute learn-mcp-step-04-cimd-test-auth --remote --file migrations/initial.sql --config wrangler.nonproduction.jsonc
  npm exec wrangler -- d1 execute learn-mcp-step-04-cimd-test-auth-schema-tmp --remote --file migrations/initial.sql --config wrangler.nonproduction.jsonc
  ```

- **Production-target safety check:** the non-production Worker name is `learn-mcp-step-04-cimd-test`, not production `learn-mcp-step-04`. It references only the three named test resources above. Production [wrangler.jsonc](./wrangler.jsonc) continues to use only original production `DB` (`e56f1911-2910-4bb2-941a-e070268a5d09`) and `NOTES` (`e1e600f85b7b403c8e42545d630f4e42`) bindings. Local [wrangler.dev.jsonc](./wrangler.dev.jsonc) remains unchanged. The migration commands name the non-production databases and load the non-production config; Wrangler deploy is explicitly configured with `wrangler.nonproduction.jsonc`. No production IDs appear in the non-production config and no test IDs remain in the production config.
- **D1 schema initialization:** the user reports that both isolated test D1 databases were initialized successfully from `migrations/initial.sql` (44 queries each). No additional migration was run during this preparation.
- **Required non-production Worker secrets:** source inspection confirms the complete secret set is `BETTER_AUTH_SECRET` (Better Auth signing/encryption), `MIGRATION_SECRET` (development-only migration endpoint bearer protection), and `CIMD_RELAY_HMAC_SECRET` (Worker-to-Render relay authentication). `CIMD_RELAY_URL` and `BETTER_AUTH_URL` are ordinary non-secret Wrangler vars; `ENVIRONMENT` is a non-secret environment selector. The non-production config contains the verified Render relay endpoint `https://step-04-cimd-node-relay.onrender.com/v1/fetch`.
- Generate fresh test-only `BETTER_AUTH_SECRET` and `MIGRATION_SECRET` independently with an approved password manager's cryptographic random generator (at least 32 random bytes each). Do not use production values, place values in source or documentation, save them in shell history, or pass them as command-line arguments. Enter them only when Wrangler prompts. For `CIMD_RELAY_HMAC_SECRET`, manually enter the fresh test-only value already configured in Render; the Worker and Render values must match. Neither value has been read, printed, copied, or compared.
- **Secret provisioning commands (confirmed, not executed):** from `step-04-auth/`, invoke each separately and enter its value only at Wrangler's hidden prompt:

  ```sh
  npm exec wrangler -- secret put BETTER_AUTH_SECRET --config wrangler.nonproduction.jsonc
  npm exec wrangler -- secret put MIGRATION_SECRET --config wrangler.nonproduction.jsonc
  npm exec wrangler -- secret put CIMD_RELAY_HMAC_SECRET --config wrangler.nonproduction.jsonc
  ```

- **Deployment command (not executed; wait for explicit user approval):** after the secrets are provisioned, the command is `npm run deploy:nonproduction`. Its package script explicitly runs `wrangler deploy --config wrangler.nonproduction.jsonc`, targets Worker `learn-mcp-step-04-cimd-test`, and does not use production [wrangler.jsonc](./wrangler.jsonc). Do not run until explicitly approved:

  ```sh
  npm run deploy:nonproduction
  ```

- The config has `ENVIRONMENT=development` only on this separately named test Worker, enabling disposable signup and the existing migration endpoint, which remains bearer-secret-protected and rejects all non-development environments. Keep this Worker limited to test accounts and disposable resources.
- **Non-production OAuth redirect-envelope test command:** `STEP04_NONPRODUCTION_WORKER_URL=https://learn-mcp-step-04-cimd-test.uf-firstmcp.workers.dev npm run test:relay:nonproduction`. This makes a real OAuth authorization request and validates the Worker’s redirect envelope. It does not create an OAuth session or call MCP tools, and it does not prove a fresh Render relay request or HMAC acceptance.
- **Current blockers:** the user reports both test D1 schemas are now initialized. Worker secret provisioning and deployment remain pending. Do not deploy until the three secrets are configured and the deployment is explicitly approved. No migration, secret operation, or deployment was performed during this update; no secret values were read or printed.
- **Local verification after preparation:** relay/config suite **18/18 passed**, including assertions for the exact isolated D1/KV IDs, Worker name, deployment script, and Render relay endpoint; strict Step 04 Worker TypeScript typecheck passed. Earlier Step 04 Worker suite **101/101 passed** and isolated CIMD integration POC **9/9 passed** with strict checks. The remote authenticated relay test remains pending the isolated Worker deployment and secret provisioning.

## Public Node.js hosting availability check

- Read-only inspection on 2026-12-11 found no existing public HTTPS Node.js relay configuration in this step: its only relay endpoint is the loopback URL in `wrangler.dev.jsonc`, the Node service has no hosting manifest, and `.dev.vars` contains Better Auth and migration variable names but no public relay URL or hosting credential names. Secret values were not read or recorded.
- Wrangler authentication was available. Read-only Cloudflare listings showed the existing Step 04 D1 database and KV namespaces, but no deployed Worker named `learn-mcp-step-04`; the deployment lookup returned “This Worker does not exist on your account.” The D1 listing reported zero tables. These resources were only listed, not changed.
- A read-only `wrangler containers list` could not inspect Containers: Cloudflare returned that the account does not have access and that deploying Containers requires the Workers Paid plan. Workers Paid was not enabled or purchased.
- **Decision:** no already-configured, approved, free, publicly reachable HTTPS Node.js hosting environment was discoverable, so public relay setup and real Claude/ChatGPT account sign-in were not attempted. The local loopback relay and protocol tests remain available, but they do not establish public connectivity or client-account integration.
- **Missing infrastructure and next action:** provide or approve access to an existing free public HTTPS Node.js host, its public relay URL, and a fresh test-only HMAC secret provisioned securely to both the non-production Worker and relay. Then deploy only under a separate non-production identity, verify the relay and OAuth discovery paths, and proceed to real Claude and ChatGPT sign-in. Do not use Cloudflare Containers unless the account is independently authorized for that plan; no plan upgrade is requested or implied.
- No production Worker, D1, KV, secret, configuration, or Git state was changed. No deployment or external resource was created.

## Actual Worker OAuth + CIMD end-to-end verification

- [actual-worker-e2e/worker.node-test.mjs](./actual-worker-e2e/worker.node-test.mjs) starts the actual Step 04 Worker with `wrangler.dev.jsonc`, a disposable local D1 initialized from `migrations/initial.sql`, a temporary isolated persistence directory, and fresh temporary Better Auth, migration and CIMD HMAC secrets. It starts the existing Node relay on loopback and cleans up the Worker, relay, D1 state and temporary secrets after the run. It does not use a remote Wrangler mode.
- The live Worker signup produced a disposable local account and session. A Claude metadata authorization request and the ChatGPT OAuth authorization-code flow both went through the actual Worker and reached the Node relay. For deterministic protocol tests, the relay's injected `fetchResource` upstream returns test metadata and keys; the Worker-to-relay HMAC, nonce, timestamp, relay URL/method policy and HTTP path are real, but this injected upstream does not invoke `@better-auth/cimd/node`.
- The ChatGPT fixture uses `private_key_jwt` and points to the exact allowed ChatGPT JWKS URL. The test signs the token-endpoint client assertion with a disposable key. During actual Worker token processing, Better Auth requested that JWKS through `cimd()`'s callback; the relay recorded the signed request and supplied the matching test public key. The actual Worker OAuth verifier and callback path are exercised, while official Node DNS/TLS transport is covered separately by deterministic tests and the live metadata/JWKS suite.
- The OAuth protocol completed through the actual Worker: authorization request, login/signup session, consent, client callback with matching `state`, S256 PKCE code exchange, private-key client assertion validation, access/refresh issuance, refresh exchange, and MCP requests authenticated by both the initial and refreshed access tokens. The authenticated MCP calls created/listed/read a tenant-scoped note and successfully invoked admin-only `list_company_members`.
- Negative coverage: invalid suffix-spoof metadata was rejected before relay access; a bad relay signature received 401; an unavailable relay caused actual Worker discovery to fail; wrong resource was rejected during token exchange. Separate Worker-runtime regression tests reject expired and wrong-audience JWTs and mismatched protected-resource expectations. Existing Worker tests continue to cover non-admin authorization, unauthenticated access and tenant isolation.
- OAuth callback `state` is a client-side responsibility. The harness asserts the returned callback state exactly equals the request state before exchanging its code; the Worker does not receive the external client's callback and cannot itself perform that client-side comparison.
- This is protocol-level local testing, not a real Claude or ChatGPT account sign-in. No client account credentials, client-operated browser, production endpoints, deployed Worker, production D1/KV or production secrets were used.
- Current actual Worker E2E command: `npm run test:e2e:local`; **2/2 tests passed**.

### Deterministic TLS hostname-mismatch fixture

- [node-transport-internals.node-test.mjs](./cimd-node-service/test/node-transport-internals.node-test.mjs) now generates a temporary local self-signed CA/server certificate for `wrong-host.invalid`, trusts that certificate only within the test request, routes the official `@better-auth/cimd/node` transport's test connection to a loopback TLS server while retaining `chatgpt.com` as the requested host/SNI, and asserts `ERR_TLS_CERT_ALTNAME_INVALID`.
- The request retains normal certificate verification (`rejectUnauthorized: true`); no TLS verification is disabled. The prior flaky `wrong.host.badssl.com` probe was removed from the live suite. The local mismatch test passed, while the live suite tests live metadata/JWKS retrieval only.

## Actual Worker CIMD integration — implemented and verified locally

- **API verification:** installed `@better-auth/cimd` 1.7.30 requires `fetchClientMetadataResource`; its declaration says the callback handles both client metadata and discovery-owned resources such as `jwks_uri`. Package source retains the same callback on the OAuth discovery object.
- **Actual Worker implementation:** [src/auth.ts](./src/auth.ts) now registers `jwt()`, `organization()`, `mcp()` and `cimd()`. CIMD uses the existing typed signed adapter in [worker-client.ts](./cimd-node-service/src/worker-client.ts), with an exact Claude/ChatGPT metadata-host gate. No ordinary direct-fetch fallback exists; missing relay settings, relay errors and relay authentication failures reject retrieval.
- **Files changed for this integration:** [src/auth.ts](./src/auth.ts), [src/env.d.ts](./src/env.d.ts), [worker-configuration.d.ts](./worker-configuration.d.ts), [wrangler.dev.jsonc](./wrangler.dev.jsonc), [.dev.vars.example](./.dev.vars.example), [test/auth.test.ts](./test/auth.test.ts) and this [NOTES.md](./NOTES.md). The production [wrangler.jsonc](./wrangler.jsonc), D1/KV resources and existing local `.dev.vars` were not changed.
- **Local networking:** [wrangler.dev.jsonc](./wrangler.dev.jsonc) points only to `http://127.0.0.1:8788/v1/fetch`. The actual Worker E2E and an earlier local smoke test verified Wrangler-to-relay loopback connectivity. The earlier smoke test used the official Node transport against live Claude metadata; the OAuth protocol E2E uses the deterministic injected upstream described above. Neither proves client-account sign-in.
- **Relay secret:** the key is separate from Better Auth and migration secrets. [.dev.vars.example](./.dev.vars.example) now names the local-only relay secret and explicitly uses a placeholder; users must replace it with a fresh random value and configure the same key for the local Node service. The existing `.dev.vars` was not changed. Production relay URL, key, host or resources were not configured.
- **Coverage:** the Worker tests verify CIMD discovery advertisement, signed Claude and ChatGPT metadata requests, ChatGPT JWKS request routing, unavailable/unconfigured relay failure, and an unauthorized relay response failing the actual authorization request. Node service and isolated POC suites were rerun as listed below.
- **Not production-ready:** no relay host, private production network, TLS ingress, shared replay store, rate limiting, availability ownership or secret rotation has been approved or provisioned. Real Claude/ChatGPT account sign-in remains unverified.

## CIMD Node transport integration POC (local only)

### Integration implementation phases

- **Phase 1 — Installed API inspection:** completed. `@better-auth/cimd` 1.7.30 exports `cimd(options)` with a required `fetchClientMetadataResource` option. `createCimdClientDiscovery(options)` retains that callback on the OAuth discovery object, and the package types explicitly state that the callback covers metadata documents and discovery-owned resources such as `jwks_uri`.
- **Phase 2 — Isolated Better Auth integration:** completed. [cimd-integration-poc/](/home/umar/Documents/learn-mcp/step-04-auth/cimd-integration-poc) uses Better Auth's real `cimd()`, `mcp()` and `jwt()` plugins with disposable in-memory SQLite, a loopback relay, and the existing typed Worker-side adapter. It does not copy or import the production Worker implementation.
- **Phase 3 — Discovery/JWKS and OAuth regression:** completed locally. Seven isolated integration tests passed: initialization/discovery, Claude metadata, ChatGPT metadata/JWKS, invalid URL rejection, pre-registered OAuth, MCP bearer verification and discovery callback coverage.
- **Phase 4 — Complete authorization-code flow:** completed locally. The harness now drives login, consent, callback/state, PKCE exchange, access/refresh issuance, refresh and authenticated MCP requests using installed Better Auth endpoints only.

### Integration architecture and request flow

```text
isolated Better Auth test Worker configuration
  -> mcp() + jwt() + cimd({ fetchClientMetadataResource })
  -> signed loopback adapter request
  -> isolated Node HTTP relay
  -> @better-auth/cimd/node
  -> Claude / ChatGPT metadata or JWKS endpoint
```

The OAuth flow remains Better Auth's built-in MCP/OAuth provider. No second `oauthProvider()` is created. The integration uses no production D1 binding or production secrets. The relay callback is supplied only to `cimd()` and remains the only callback for CIMD metadata and discovery-owned JWKS resources.

### Integration files and API decisions

- [src/integration-auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/cimd-integration-poc/src/integration-auth.ts) is strict-typed and constructs the isolated `jwt()`, `organization()`, `mcp()` and `cimd()` configuration using the installed package types.
- [src/harness.mjs](/home/umar/Documents/learn-mcp/step-04-auth/cimd-integration-poc/src/harness.mjs) initializes Better Auth against disposable in-memory SQLite for runtime integration tests.
- [test/integration.node-test.mjs](/home/umar/Documents/learn-mcp/step-04-auth/cimd-integration-poc/test/integration.node-test.mjs) uses Node's test runner so Vitest cannot collect it as a Worker test.
- The exact supported API is `cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28", ... })`. `createCimdClientDiscovery(options)` retains the callback in the OAuth provider discovery object and exposes `jwksStaleIfError` for discovery-owned JWKS fallback behavior.

### Integration test coverage and results

- Better Auth and CIMD discovery initialization: passed.
- Claude metadata fetch through the signed relay: passed.
- ChatGPT metadata fetch through the signed relay: passed.
- ChatGPT JWKS fetch through the same relay callback path: passed for the live direct JWKS transport test.
- Host, scheme and suffix-spoof rejection: passed.
- Pre-registered OAuth authorization and MCP protected-resource discovery: passed in the isolated harness.
- Missing/invalid MCP bearer tokens and valid resource-bound JWT verification: passed in the isolated harness.
- Tenant-scoped notes: passed for same-org cross-user isolation, same-user cross-org isolation, creation, read, update, delete and paginated listing.
- Admin member listing: passed for admin, member denial, cross-organization denial, missing authentication and malformed tenant context.
- The installed discovery object explicitly retains `fetchClientMetadataResource` for metadata and JWKS-owned resources; the ChatGPT JWKS live fetch passed through that callback.
- Real Claude/ChatGPT OAuth sign-in: not claimed or verified here. The live Claude endpoint showed one transient external 502 on an intermediate rerun and passed on retry; this is endpoint availability evidence, not OAuth sign-in proof.
- Complete local authorization-code flow: passed. It exercised disposable signup/login, consent, signed callback state, PKCE exchange, access-token issuance, refresh-token issuance, refresh exchange and both initial/refreshed MCP bearer requests.
- Invalid verifier, wrong callback state, expired/wrong-resource JWT, wrong audience and wrong resource were rejected or detected in the isolated harness.
- Relay authentication negatives: passed for missing, tampered, expired, replayed and unauthorized requests.

### Final local validation

- Isolated integration POC: 9/9 tests passed; strict TypeScript typecheck passed.
- Existing Node CIMD service: 13/13 deterministic tests passed; strict TypeScript typecheck passed.
- Existing Node live suite: 1/2 passed in the final rerun. The live Claude, ChatGPT and JWKS transport test passed. The separate external mismatched-certificate probe was UNVERIFIED because `wrong.host.badssl.com` returned `ECONNRESET` rather than a TLS certificate mismatch after repeated reruns. This is an external-network availability limitation, not a successful mismatch result.
- Existing Step 04 Worker suite at that earlier POC checkpoint: 95/95 passed; strict Step 04 typecheck passed. The current suite is 100/100.
- No POC test or live check proves real Claude/ChatGPT OAuth sign-in, consent, authorization-code exchange or refresh-token behavior. Real client sign-in remains unverified.

### Tenant isolation implementation

- Note keys now use `org:<organizationId>:user:<userId>:note:<noteId>`. The org and user segments come only from verified MCP `AuthInfo.extra.sub` and `AuthInfo.extra.orgId`, after exact membership and role re-validation against D1.
- The note tools and note resources now derive one tenant context per callback and fail closed if authentication or membership is missing or malformed. Tool arguments do not accept organization or user IDs.
- The update, delete and read paths use the caller-scoped KV key. Listing and pagination use only the caller-scoped prefix. Resource listing and reading are scoped the same way.
- `list_company_members` is admin-only. Its role and organization are re-checked from D1; it never accepts organization or role tool arguments and returns only user ID, display name and role.

## Final acceptance audit — 2026-12-11

### Overall acceptance status: PARTIAL / NOT READY FOR BOOTCAMP ACCEPTANCE

Since this audit was first written, tenant-scoped notes, admin-only member listing and CIMD configuration have been added to the actual Worker and verified locally. Acceptance remains **PARTIAL / NOT READY**: the Node relay has no approved production host or private production network, no production relay settings have been provisioned, real Claude/ChatGPT account sign-in is unverified, and the remaining submission evidence is absent.

### Official requirements matrix

| Requirement | Implementation location | Evidence | Status |
|---|---|---|---|
| Better Auth OAuth server uses Cloudflare D1 | [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts), [wrangler.jsonc](/home/umar/Documents/learn-mcp/step-04-auth/wrangler.jsonc) | D1 binding and Better Auth database adapter; migration tests | PASS |
| `mcp()` is the OAuth server; no separate `oauthProvider()` | [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts) | `mcp()` plugin is configured; no second provider call exists | PASS |
| `jwt()` plugin issues/verifies MCP access tokens | [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts), [src/index.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/index.ts) | 101 Worker tests plus actual Worker OAuth-issued access/refresh tokens and authenticated MCP calls | PASS locally |
| Organizations and personal first-sign-in company | [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts), [src/tenant.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/tenant.ts) | Organization plugin and personal-company helper exist | PASS |
| OAuth authorization-server and protected-resource discovery | [src/index.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/index.ts) | Worker tests pass discovery checks | PASS |
| `/mcp` rejects missing/invalid tokens and validates issuer/audience/resource | [src/index.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/index.ts) | Missing, invalid, valid JWT and wrong-audience tests pass | PASS |
| Verified identity and org claims available to MCP dispatch | [src/index.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/index.ts) | `toMcpAuthInfo()` forwards `sub`, `orgId`, `azp`, scopes and resource; forwarding test passes | PASS |
| Current membership/role re-checked for tenant decisions | [src/tenant.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/tenant.ts) | Membership helper queries D1 by exact user and organization and all tool contexts revalidate it | PASS |
| Notes isolated per company and owner with token-derived keys | [src/server.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/server.ts), [src/tenant.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/tenant.ts) | KV keys are `org:<orgId>:user:<userId>:note:<id>`; every tool/resource/prompt revalidates membership | PASS |
| Admin-only `list_company_members` with role check | [src/server.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/server.ts), [src/tenant.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/tenant.ts) | Tool exists, reads the caller's verified org and rechecks actual D1 admin role | PASS |
| D1 migration and local/production separation | [migrations/initial.sql](/home/umar/Documents/learn-mcp/step-04-auth/migrations/initial.sql), [src/migrate.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/migrate.ts), [wrangler.dev.jsonc](/home/umar/Documents/learn-mcp/step-04-auth/wrangler.dev.jsonc) | Migration initialization and database-separation tests pass | PASS |
| `cimd()` is registered in the actual Worker | [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts) | Actual Worker discovery advertises CIMD; 101 Worker tests and actual local Worker OAuth pass; production relay configuration is absent | PARTIAL |
| Claude CIMD metadata uses the actual Worker's secure relay callback | [worker.node-test.mjs](/home/umar/Documents/learn-mcp/step-04-auth/actual-worker-e2e/worker.node-test.mjs), [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts) | Actual local Worker request reached the relay with a deterministic Claude metadata fixture; a separate live Node test fetched the real Claude document | PASS locally; client sign-in NOT VERIFIED |
| ChatGPT CIMD metadata and JWKS use the actual Worker's secure callback | [worker.node-test.mjs](/home/umar/Documents/learn-mcp/step-04-auth/actual-worker-e2e/worker.node-test.mjs), [src/auth.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/auth.ts) | Actual Worker OAuth retrieved fixture metadata and JWKS through the signed relay during `private_key_jwt` verification; separate live Node test retrieved real ChatGPT metadata and JWKS | PASS locally; client sign-in NOT VERIFIED |
| Secure redirect, timeout, 304, size and abort semantics | [server.ts](/home/umar/Documents/learn-mcp/step-04-auth/cimd-node-service/src/server.ts), [transport.node-test.mjs](/home/umar/Documents/learn-mcp/step-04-auth/cimd-node-service/test/transport.node-test.mjs) | 14/14 deterministic Node tests pass | PASS locally |
| DNS validation, IP pinning and TLS hostname verification | Official Node transport in [cimd-node-service/](/home/umar/Documents/learn-mcp/step-04-auth/cimd-node-service) | Resolve/pin behavior and the generated wrong-host certificate rejection pass; live metadata/JWKS retrieval passes | PASS locally |
| Complete local OAuth authorization-code flow | [worker.node-test.mjs](/home/umar/Documents/learn-mcp/step-04-auth/actual-worker-e2e/worker.node-test.mjs), [integration.node-test.mjs](/home/umar/Documents/learn-mcp/step-04-auth/cimd-integration-poc/test/integration.node-test.mjs) | Actual Worker signup, consent, state check, PKCE, private-key assertion, code/refresh exchange and authenticated MCP calls pass; separate POC remains green | PASS locally; real clients NOT VERIFIED |
| Real Claude or Claude Desktop account sign-in | No production CIMD integration or deployed resource evidence | None | NOT VERIFIED |
| Real ChatGPT custom-MCP account sign-in | No production CIMD integration or deployed resource evidence | None | NOT VERIFIED |
| Claude/ChatGPT screenshots and live `/mcp` URL | [NOTES.md](/home/umar/Documents/learn-mcp/step-04-auth/NOTES.md) and submission folder | No live URL, screenshots or client evidence found | NOT VERIFIED |
| Project defence | Submission checklist | No defence link or evidence in NOTES | NOT VERIFIED |
| Step practice answers and reflection | [NOTES.md](/home/umar/Documents/learn-mcp/step-04-auth/NOTES.md) | No practice-answer line or final three-line reflection found | FAIL |
| Optional SSO/Enterprise-Managed Authorization build | No `@better-auth/sso` dependency or SSO implementation | Optional in README, but no implementation or limitation explanation found | NOT VERIFIED / optional |
| Security review and secret handling | [src/migrate.ts](/home/umar/Documents/learn-mcp/step-04-auth/src/migrate.ts), [.dev.vars.example](/home/umar/Documents/learn-mcp/step-04-auth/.dev.vars.example), tests | Migration and JWT checks pass; POC HMAC replay checks pass | PARTIAL |

## Actual test and typecheck results

- Step 04 Worker: **101/101 passed** in 3 test files; includes expired JWT, wrong audience and wrong protected-resource expectation rejection.
- Step 04 strict TypeScript: **passed**.
- CIMD integration POC: **9/9 passed**.
- Integration POC strict TypeScript: **passed**.
- Actual Worker local OAuth/CIMD/JWKS/MCP E2E: **2/2 passed**.
- Node deterministic transport: **14/14 passed**, including the generated local TLS hostname-mismatch fixture.
- Node service strict TypeScript: **passed**.
- Live Node transport: **1/1 passed** for live Claude metadata, ChatGPT metadata and ChatGPT JWKS retrieval.
- Strict Step 04 Worker, POC and relay TypeScript checks: all **passed**.

## Production Worker versus isolated POC

The actual Worker source now registers `cimd()` and the signed adapter, and its local Wrangler-to-Node loopback path was exercised. The OAuth protocol harness remains a separate in-memory POC; it is not the actual Worker. The relay service remains local-only, and the production [wrangler.jsonc](/home/umar/Documents/learn-mcp/step-04-auth/wrangler.jsonc) has no relay URL or secret. No real Claude or ChatGPT account sign-in has been performed.

## Remaining work in priority order

1. Obtain maintainer approval for any production Node host, region/cost/data handling, private network path, TLS ingress, replay storage, secret rotation, rate limiting and operations ownership; none is approved or provisioned.
2. Configure a production-only relay endpoint and secret through approved secret management, then test production transport and real Claude/ChatGPT sign-in only after approval.
3. Use a real Claude/ChatGPT account and client-managed browser only after a learner-controlled, approved deployment is available; local protocol tests do not establish client integration.
4. Record the project defence, add live `/mcp` URL and three Reflection lines, answer and mark the practice questions, then tag/submission steps if the learner chooses.
5. Decide whether optional SSO/Enterprise-Managed Authorization is to be implemented; it is optional in the README.

No production D1, KV, secrets, migrations or Cloudflare resources were modified in this audit. No POC implementation file was changed. Git state was read only; no commit, push, tag or deployment occurred.

## CIMD Node transport and actual Worker integration (local only)

The OAuth server, MCP Worker, Better Auth configuration and D1 remain in the existing Cloudflare Worker. Locally, the Worker calls a loopback Node.js service for CIMD-owned HTTPS resources through its `cimd()` callback and the signed adapter. The Render configuration prepares a separate public HTTPS relay for isolated testing, but it has not been deployed and is not production-ready.

### Why the transport is separate

The installed `@better-auth/cimd` 1.7.30 transport contract requires resolving a hostname once, validating every DNS answer, dialing only those validated addresses, keeping the original hostname for TLS identity verification, and refusing redirects. Ordinary Worker `fetch()` cannot pin the socket to an address found by a separate DNS lookup, because Fetch owns its DNS and peer selection. An allowlist or `global_fetch_strictly_public` is useful defense-in-depth but does not demonstrate resolve-once pinning. The official `@better-auth/cimd/node` transport implements the DNS validation, pinned `https.request` lookup, original-host TLS verification and no-follow redirect behavior in Node.

### Implemented local request flow

1. The Worker receives an OAuth request and `@better-auth/cimd` asks its configured `fetchClientMetadataResource` callback for a client metadata document or a discovery-owned resource such as `jwks_uri`.
2. The Worker helper serializes only the resource URL, `GET`/`HEAD` method and approved cache headers. It signs the body digest, timestamp, nonce, HTTP method and fixed relay path with a relay-specific HMAC-SHA-256 secret.
3. The Node service verifies the signature in constant time, checks the timestamp and one-use nonce, enforces a strict URL/method/header allowlist, and calls the official `@better-auth/cimd/node` transport.
4. The Node transport validates DNS answers and pins the HTTPS connection. The relay bounds the response body and returns the status, safe response headers and body without following redirects. Better Auth remains responsible for validating the CIMD document and interpreting 304/error responses.

The exact local allowlist currently covers Claude's metadata document and ChatGPT's metadata document and JWKS endpoint. A newly discovered client/JWKS URL must be reviewed and explicitly added at both boundaries before use; the service is not a general URL fetcher.

### Security controls in the local integration

- The local server binds only to `127.0.0.1` (or explicitly `::1` through the server API); startup refuses non-loopback binds.
- The relay requires a fresh, relay-specific 32-byte secret. It must not reuse `BETTER_AUTH_SECRET`, a D1 credential, or any production credential.
- HMAC-SHA-256 covers the request body digest, method, fixed path, timestamp and nonce; signatures are compared with `timingSafeEqual`.
- Requests older than 30 seconds, reused nonces, oversized request bodies and excessive in-flight work are rejected.
- Only exact HTTPS client metadata/JWKS URLs, `GET`/`HEAD`, and `Accept`/conditional cache headers are allowed. Userinfo, non-default ports, query strings, fragments, IP literals, unapproved paths and suffix-spoofed hosts are refused.
- The official Node transport performs resolve-once DNS validation, rejects non-public answers, pins validated addresses, preserves the original TLS hostname, honors aborts, and does not follow redirects.
- The relay applies a 4.5-second timeout and a 5 KiB response limit; it does not forward hop-by-hop headers or internal error details.

The replay cache in this local prototype is process memory. It does not survive restart or coordinate across multiple instances. A production deployment must use a shared atomic nonce store or an equally strong replay-control design, in addition to private ingress, TLS, rate limits, observability and secret rotation. A restart is not a sufficient replay defense if the same signing secret remains active.

### Local setup and tests

From `step-04-auth/cimd-node-service/`:

```sh
npm install
npm test
npm run typecheck
npm run test:live
```

`npm test` runs deterministic policy, signing, replay, response-semantics, cancellation/timeout, size-limit, official transport, generated local TLS hostname-mismatch, Render config and public health checks. `npm run test:live` makes real outbound HTTPS requests for Claude metadata, ChatGPT metadata and ChatGPT JWKS; it requires network access. The service itself can be started locally only after setting a new random `CIMD_RELAY_HMAC_SECRET`; `.env.example` contains instructions but no real secret. The latest deterministic suite passed 17/17, and live metadata/JWKS passed 1/1.

To run the local listener manually, copy `.env.example` to `.env`, replace the placeholder with a newly generated value using the command in that file, run `npm run build`, then run `npm run start:local`. Put the same disposable relay key in the local Worker `.dev.vars`; it must be different from `BETTER_AUTH_SECRET` and `MIGRATION_SECRET`. Run the Worker with `npm run dev`; [wrangler.dev.jsonc](./wrangler.dev.jsonc) directs it to loopback port 8788. The local default remains loopback-only; do not expose it through a tunnel or public port-forward. This local Worker-to-service path was exercised successfully using a temporary environment file and disposable local D1 state.

### Deployment requirements and limits

Render is the selected provider for the isolated relay, but this preparation is not approval to deploy. Before real client testing, configure only a distinct non-production Worker, use TLS and HMAC-authenticated public ingress, provision and rotate the relay secret safely, and resolve or explicitly accept the Free-plan cold-start and in-memory replay-cache limitations. The Worker must use the relay transport for both metadata documents and `jwks_uri`; host allowlists and issuer/resource validation must remain in Better Auth, and the MCP token issuer, audience, signing, D1, OAuth flow and tenant checks must not change.

Local tests establish listener and protocol behavior, not deployed Render reachability, Worker-to-Render connectivity, cold-start timing, replay protection across restarts, or production readiness. No production Worker, D1, KV, credentials or other remote resources have been modified.

### Security and deployment review after integration POC

- The in-memory nonce cache remains process-local and volatile. Restarting the service permits nonce reuse if old signed requests are replayed; production needs a shared atomic nonce store or a nonce format with durable state.
- The relay secret is disposable and test-only. Production secret provisioning must use an approved secret manager, isolate the relay credential from `BETTER_AUTH_SECRET`, support rotation without mixed-secret windows, and avoid logging secret values.
- The local relay defaults to loopback; Render's public Web Service uses HTTPS plus the existing HMAC authentication and strict target allowlist. It must not be exposed as an unrestricted fetch proxy.
- Production ingress needs mutual or HMAC authentication, TLS termination, rate limiting, request/response limits, bounded timeouts and abort propagation.
- Logs must avoid URL query strings, authorization headers, HMAC signatures, client assertion bodies and JWT contents. Log only resource category, status, bounded timing and nonce/request IDs.
- The Node and Better Auth callback paths cover CIMD metadata and discovery-owned JWKS resources in this package implementation. Inline `jwks` remains package-validated locally. Any future JWKS origin must pass the package's cross-origin check and an exact relay allowlist entry.
- Service availability, retry behavior, shared replay state, key caching, DNS changes and TLS/egress operations remain deployment concerns. The POC is not production-ready.
