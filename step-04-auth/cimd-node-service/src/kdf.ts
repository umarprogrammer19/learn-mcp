import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// Better Auth 1.7.30 (@better-auth/utils/password) scrypt parameters.
const SCRYPT_N = 16_384;
const SCRYPT_R = 16;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 64;
const SCRYPT_MAXMEM = 128 * SCRYPT_N * SCRYPT_R * 2;
const MAX_PASSWORD_LENGTH = 1_024;
export const KDF_HASH_PATTERN = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

function scryptAsync(password: string, saltHex: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      saltHex,
      SCRYPT_KEY_LEN,
      {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: SCRYPT_MAXMEM,
      },
      (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey);
      },
    );
  });
}

export async function hashPasswordScrypt(password: string): Promise<string> {
  const saltHex = randomBytes(16).toString("hex");
  const derivedKey = await scryptAsync(password, saltHex);
  return `${saltHex}:${derivedKey.toString("hex")}`;
}

export async function verifyPasswordScrypt(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (!KDF_HASH_PATTERN.test(storedHash)) {
    return false;
  }
  const [saltHex, expectedHex] = storedHash.split(":");
  const expected = Buffer.from(expectedHex, "hex");
  const actual = await scryptAsync(password, saltHex);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseJsonObject(body: Buffer): Record<string, unknown> {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("Invalid KDF payload");
  }
  return parsed as Record<string, unknown>;
}

function validatePasswordField(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_PASSWORD_LENGTH
  ) {
    throw new TypeError("Invalid password field");
  }
  return value;
}

export function parseKdfHashRequest(body: Buffer): { password: string } {
  const record = parseJsonObject(body);
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "password") {
    throw new TypeError("Unexpected KDF hash request fields");
  }
  return { password: validatePasswordField(record.password) };
}

export function parseKdfVerifyRequest(body: Buffer): {
  password: string;
  hash: string;
} {
  const record = parseJsonObject(body);
  const keys = Object.keys(record);
  if (
    keys.length !== 2 ||
    !keys.includes("password") ||
    !keys.includes("hash")
  ) {
    throw new TypeError("Unexpected KDF verify request fields");
  }
  if (typeof record.hash !== "string" || !KDF_HASH_PATTERN.test(record.hash)) {
    throw new TypeError("Invalid password hash format");
  }
  return {
    password: validatePasswordField(record.password),
    hash: record.hash,
  };
}

export interface SlidingWindowRateLimiter {
  allow(nowMs: number): boolean;
}

export function createSlidingWindowRateLimiter(options: {
  maxRequests: number;
  windowMs: number;
}): SlidingWindowRateLimiter {
  const timestamps: number[] = [];
  return {
    allow(nowMs: number): boolean {
      const cutoff = nowMs - options.windowMs;
      while (timestamps.length > 0 && timestamps[0] <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length >= options.maxRequests) {
        return false;
      }
      timestamps.push(nowMs);
      return true;
    },
  };
}
