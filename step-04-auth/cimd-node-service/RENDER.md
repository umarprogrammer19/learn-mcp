# Render deployment: isolated CIMD relay

This config prepares only the isolated Node.js relay. It does not deploy the Worker or create a Render service. Review the settings before creating the service in Render.

## Render Dashboard settings

Create a **Web Service** from this repository and use the repository-root `render.yaml` Blueprint, or enter these settings manually:

| Setting | Value |
| --- | --- |
| Runtime | Node |
| Plan | Free |
| Root Directory | `step-04-auth/cimd-node-service` |
| Build Command | `npm ci && npm run build` |
| Start Command | `npm start` |
| Health Check Path | `/health` |

Render supplies `PORT` at runtime. The Blueprint sets `CIMD_RELAY_HOST=0.0.0.0` so the web service listens on Render's public interface.

## Environment variables

Configure these names in the service's Environment page:

| Name | Required | Value source |
| --- | --- | --- |
| `CIMD_RELAY_HMAC_SECRET` | Yes | Generate a fresh random 32-byte base64url value. Store it as a secret in Render; use the same value only in the isolated non-production Worker secret configuration. Never put it in this repository or logs. |
| `CIMD_RELAY_HOST` | Set by Blueprint | `0.0.0.0`; non-secret listener configuration. |
| `PORT` | Supplied by Render | Do not set manually; the service reads Render's assigned port. |

Do not configure `CIMD_RELAY_PORT`. It is not used. Do not expose this relay as a general URL fetch proxy: its HMAC, timestamp, replay, URL allowlist, redirect, TLS, timeout, and response-size controls must remain enabled.

## Redacted request correlation

The Worker sends a random correlation UUID covered by the HMAC signature. After timestamp, signature, one-use nonce, and capacity checks succeed, the relay sets the fixed `x-cimd-relay-auth: accepted` response marker and writes a JSON `cimd_relay_request_accepted` event with only the event name, acceptance timestamp, and correlation UUID. The relay strips any upstream marker before setting its own. The Worker reads only this marker, logs a boolean in its matching `cimd_relay_response_received` event with the correlation UUID, timestamp, and HTTP status, then removes the marker before returning the response to Better Auth. Neither event includes request URLs, arbitrary headers, bodies, nonces, signatures, credentials, or personal data. Match events by correlation UUID; `relayAuthAccepted: true` in Cloudflare logs is evidence that the relay's authenticated handler accepted that request. A successful OAuth redirect alone is not evidence that the relay accepted a fresh request.

## Node parser diagnostic

The Node server explicitly sets `maxHeaderSize` to **32 KiB** in `createServer` (up from Node's 16 KiB default). The relay enforces a maximum of **32 header fields** before authentication. Node's `server.maxHeadersCount` is set to 33 as a one-field sentinel: Node otherwise silently truncates `rawHeaders` at the configured count, which would make an over-limit request indistinguishable from a request with exactly 32 fields. The relay therefore observes one extra field and returns an empty 431 with `x-cimd-relay-stage: node-header-count`; larger requests remain bounded by Node's 33-field collection cap. A signed request with 32 fields reaches authentication, while 33 fields are rejected before authentication or fetching. The Worker logs only this recognized fixed stage and strips it before returning the response to Better Auth. No request-body, timeout, response-size, authentication, nonce, URL-policy, redirect, or TLS setting is changed.

The Node server handles HTTP parser errors before the relay application handler. For `HPE_HEADER_OVERFLOW`, it returns a minimal `431` response with the fixed `x-cimd-relay-stage: node-parser` header and emits `cimd_relay_parser_error` with the fixed parser code, bounded numeric measurements (`observedHeaderBytes`, `observedHeaderFieldCount`, and `largestHeaderFieldLineBytes`), and `measurementCompleteness`. The measurements exclude the request line, the terminating blank line, and any body. Field-line byte lengths exclude CRLF; aggregate bytes include each observed field line's CRLF. Node documents `clientError.rawPacket` as the current parser buffer, which may be partial, so measurements are labeled `partial_lower_bound` unless a valid complete header terminator is present. Parsing stops at the terminator or after a bounded 64 KiB scan. The raw buffer is used synchronously and never logged or retained.

At service startup, the relay logs only the fixed `cimd_relay_http_config` event, `process.version`, and Node's effective `http.maxHeaderSize` value. No environment variables or other runtime configuration are logged.

Seeing `relayStage: "node-parser"` is evidence that this response passed through the Node parser-error handler. An absent or unrecognized stage is inconclusive; it does not identify Render ingress, prove HMAC rejection, or prove that a particular upstream responded. The measurements can distinguish a large observed individual field line from many individually smaller lines contributing to aggregate size, but incomplete captures are only lower bounds and do not prove the missing portion's size or contents.

## Before using the service

The relay's public URL must not be added to the production Worker. First prepare a separately identified non-production Worker configuration and set its relay URL and matching test-only HMAC secret through approved secret storage. Then verify `/health`, authenticated Worker-to-relay requests, metadata/JWKS retrieval, and the negative security cases. This document and Blueprint alone do not authorize deployment or change any Worker resources.
