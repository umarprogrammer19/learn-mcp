# Step 04 notes

## Render Free relay preparation — 2026-12-11

- Render was selected by the user for the isolated relay. Preparation is local only: no Render service or resource was created, no deployment was triggered, and no credentials or secret values were requested or recorded.
- The Node listener now reads Render's assigned `PORT`, supports `CIMD_RELAY_HOST=0.0.0.0` for the Render public interface, and retains `127.0.0.1` as the safe local default. It rejects any other bind host. Local runs use `PORT=8788` and `CIMD_RELAY_HOST=127.0.0.1` from `.env.example`.
- Added repository-root [render.yaml](../render.yaml) for a Free Node Web Service using root directory `step-04-auth/cimd-node-service`, build command `npm ci && npm run build`, start command `npm start`, and health check `/health`. The Blueprint sets `CIMD_RELAY_HOST=0.0.0.0` and declares `CIMD_RELAY_HMAC_SECRET` as a dashboard-supplied secret (`sync: false`). Render supplies `PORT`; it is not declared as a manually configured variable. The secret must be a fresh test-only 32-byte base64url value, set manually in Render and separately in the isolated non-production Worker.
- The `/health` endpoint already existed and remains deliberately minimal: `GET /health` responds `200`, `ok`, and `Cache-Control: no-store`; it returns no secret or service internals. Added a public-bind health test.
- Security behavior remains unchanged: HMAC-SHA-256 over timestamp, nonce, method, path and body digest; 30-second timestamp window; one-use UUID nonce checks; exact HTTPS metadata/JWKS URL and method/header allowlists; manual redirect handling; official Node transport TLS/DNS validation; 4.5-second upstream timeout; bounded request and response sizes; bounded concurrent requests; and no direct-fetch fallback. The full deterministic suite, including TLS hostname mismatch, passed **17/17**; live metadata/JWKS checks passed **1/1**; strict relay typecheck passed.
- Render's official Free-plan documentation says services spin down after 15 minutes without inbound traffic and take about one minute to spin back up. A cold-start delay may exceed the MCP client's or Worker request's available time budget, so cold-start/wake-up behavior needs end-to-end verification before real client testing; do not increase or remove the relay's bounded timeouts to mask failures.
- The nonce cache is still in process memory. Render Free currently provides a single instance, but restarts/spin-downs clear replay history; timestamp checks limit replay age but do not provide durable one-use replay protection across restarts. A shared atomic nonce store or an equally strong durable replay design remains a security blocker for production use.
- **Manual Dashboard settings:** create a Web Service from this repository's `render.yaml` Blueprint; confirm service name `step-04-cimd-node-relay`, Node runtime, Free plan, the root/build/start/health settings above, and set only `CIMD_RELAY_HMAC_SECRET` as a manually supplied secret. Keep `CIMD_RELAY_HOST` at the Blueprint value `0.0.0.0`; do not manually define Render's `PORT`. After creating the service, update only an isolated non-production Worker with its public relay URL and the matching test-only secret. Do not point the production Worker at this relay.
- Added [cimd-node-service/RENDER.md](./cimd-node-service/RENDER.md) with Dashboard settings, environment-variable names, and deployment boundaries. No production Worker, D1, KV, secrets, or Git state was changed.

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
