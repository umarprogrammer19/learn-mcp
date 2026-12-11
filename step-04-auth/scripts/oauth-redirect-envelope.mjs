export async function validateOAuthRedirectEnvelope(response, expectedOrigin) {
  if (response.status !== 200) {
    const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "unknown content type";
    throw new Error(
      `OAuth authorization endpoint returned HTTP ${response.status} (${contentType}); expected HTTP 200.`,
    );
  }

  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new Error("OAuth authorization endpoint did not return JSON.");
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("OAuth authorization endpoint returned malformed JSON.");
  }

  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.redirect !== true ||
    typeof payload.url !== "string"
  ) {
    throw new Error("OAuth authorization endpoint returned an invalid redirect envelope.");
  }

  const workerOrigin = new URL(expectedOrigin);
  let target;
  try {
    target = new URL(payload.url, `${workerOrigin.origin}/`);
  } catch {
    throw new Error("OAuth authorization endpoint returned an invalid redirect URL.");
  }

  if (
    target.origin !== workerOrigin.origin ||
    target.username ||
    target.password ||
    !["/login", "/consent"].includes(target.pathname)
  ) {
    throw new Error("OAuth authorization endpoint returned an untrusted redirect URL.");
  }

  return target.pathname;
}
