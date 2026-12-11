import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface SignedRequestFields {
  timestamp: string;
  nonce: string;
  correlationId: string;
  method: string;
  path: string;
  body: Uint8Array;
}

export function bodyDigest(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export function signaturePayload(fields: SignedRequestFields): string {
  return [
    fields.timestamp,
    fields.nonce,
    fields.correlationId,
    fields.method,
    fields.path,
    bodyDigest(fields.body),
  ].join("\n");
}

export function signRequest(secret: string, fields: SignedRequestFields): string {
  return createHmac("sha256", secret)
    .update(signaturePayload(fields))
    .digest("hex");
}

export function verifyRequest(
  secret: string,
  fields: SignedRequestFields,
  providedSignature: string,
): boolean {
  if (!/^[a-f0-9]{64}$/.test(providedSignature)) return false;
  const expected = Buffer.from(signRequest(secret, fields), "hex");
  const actual = Buffer.from(providedSignature, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
