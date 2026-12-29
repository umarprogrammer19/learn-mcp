import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TARGET_PROFILES = {
  staging: {
    d1Name: "learn-mcp-step-18-staging-auth",
    kdfPath: "/v1/step-18-staging/kdf/hash",
  },
  production: {
    d1Name: "learn-mcp-step-18-auth",
    kdfPath: "/v1/step-18/kdf/hash",
  },
};

function resolveTarget() {
  const envFlagIdx = process.argv.indexOf("--env");
  const rawEnv =
    (envFlagIdx !== -1 ? process.argv[envFlagIdx + 1] : undefined) ||
    process.env.STEP18_ENV ||
    "staging";
  const profile = TARGET_PROFILES[rawEnv];
  if (!profile) {
    throw new Error(`Unsupported target "${rawEnv}". Expected "staging" or "production".`);
  }
  const configText = fs.readFileSync(
    path.resolve(import.meta.dirname, "../cloudflare.config.ts"),
    "utf8",
  );
  const d1Match = configText.match(
    new RegExp(`d1Name:\\s*"${profile.d1Name}",\\s*d1Id:\\s*"([^"]+)"`),
  );
  const d1DatabaseId = process.env.D1_DATABASE_ID || d1Match?.[1];
  if (!d1DatabaseId || /^00000000-/.test(d1DatabaseId)) {
    throw new Error(`Real D1 database ID not found for ${rawEnv} (${profile.d1Name}). Set D1_DATABASE_ID or update cloudflare.config.ts.`);
  }
  const kdfPath = profile.kdfPath;
  const kdfUrl = process.env.RENDER_KDF_URL || `https://step-04-cimd-node-relay.onrender.com${kdfPath}`;
  return { envName: rawEnv, d1DatabaseId, kdfPath, kdfUrl };
}

const TARGET = resolveTarget();
const D1_DATABASE_ID = TARGET.d1DatabaseId;
const RENDER_KDF_URL = TARGET.kdfUrl;
const RENDER_KDF_PATH = new URL(RENDER_KDF_URL).pathname;

const ADMINS = [
  {
    label: "Shared Admin (Axora)",
    userId: "66f4ffd5-cfd1-48f6-aa98-24a6e671e901",
    name: "Umar Farooq",
    email: "umarofficial0121@gmail.com",
    orgId: "6734d548-1ba1-4abd-9ee6-4875f2e925db",
    orgName: "Axora",
    orgSlug: "axora",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  },
  {
    label: "Enterprise Admin (Stockroom Enterprise)",
    userId: "ddff49e9-ccd-4771-ac75-c8d63b3245a9",
    name: "Enterprise Admin",
    email: "enterprise@axora.com",
    orgId: "b35d58ac-254f-488c-934d-a37b9eb2a7dd",
    orgName: "Stockroom Enterprise",
    orgSlug: "stockroom-enterprise",
    tier: "enterprise",
    databaseBinding: "HYPERDRIVE_ENTERPRISE",
  },
];

function promptHidden(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Interactive TTY is required for hidden password input."));
      return;
    }
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(wasRaw);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          reject(new Error("Aborted by user."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function getCloudflareTokenAndAccount() {
  let token = process.env.CLOUDFLARE_API_TOKEN?.trim() || "";
  if (!token) {
    const cfgPath = path.join(os.homedir(), ".config/cloudflare/config/second-account.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    token = typeof cfg.oauth_token === "string" ? cfg.oauth_token.trim() : "";
  }
  if (!token) {
    throw new Error("Cloudflare token not found. Set CLOUDFLARE_API_TOKEN or run npx cf auth login --profile second-account.");
  }

  const configuredAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "";
  if (configuredAccountId) {
    return { token, accountId: configuredAccountId };
  }

  const res = await fetch("https://api.cloudflare.com/client/v4/accounts?per_page=5", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const json = await res.json();
  const accountId = typeof json.result?.[0]?.id === "string" ? json.result[0].id.trim() : "";
  if (!res.ok || !json.success || !accountId) {
    throw new Error(`Failed to resolve Cloudflare account ID (${res.status}).`);
  }
  return { token, accountId };
}

async function queryD1(cf, sql, params = []) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${cf.accountId}/d1/database/${D1_DATABASE_ID}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cf.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
    },
  );
  const json = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(`D1 query failed (${res.status}): ${JSON.stringify(json.errors ?? [])}`);
  }
  return json.result?.[0]?.results ?? [];
}

async function hashPasswordViaStep11Kdf(password, kdfSecret) {
  const ts = String(Date.now());
  const nonce = crypto.randomUUID();
  const corr = crypto.randomUUID();
  const body = JSON.stringify({ password });
  const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
  const canonical = `${ts}\n${nonce}\n${corr}\nPOST\n${RENDER_KDF_PATH}\n${bodyHash}`;
  const sig = crypto.createHmac("sha256", kdfSecret).update(canonical).digest("hex");

  const res = await fetch(RENDER_KDF_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cimd-timestamp": ts,
      "x-cimd-nonce": nonce,
      "x-cimd-correlation-id": corr,
      "x-cimd-signature": sig,
    },
    body,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || typeof json?.hash !== "string") {
    throw new Error(`Step 13 KDF hash failed (${res.status}).`);
  }
  return json.hash;
}

async function main() {
  const kdfSecret = process.env.PASSWORD_KDF_HMAC_SECRET;
  if (!kdfSecret) {
    throw new Error("PASSWORD_KDF_HMAC_SECRET is required (run with --env-file=.env.step14).");
  }
  const cf = await getCloudflareTokenAndAccount();
  const now = new Date().toISOString();

  for (const admin of ADMINS) {
    const existingByEmail = await queryD1(
      cf,
      `SELECT id, email FROM "user" WHERE lower(email) = lower(?) LIMIT 1`,
      [admin.email],
    );
    if (existingByEmail.length > 0 && existingByEmail[0].id !== admin.userId) {
      throw new Error(`Conflict: ${admin.email} already exists with a different user ID.`);
    }

    const existingOrg = await queryD1(
      cf,
      `SELECT id, slug FROM "organization" WHERE id = ? OR slug = ? LIMIT 1`,
      [admin.orgId, admin.orgSlug],
    );
    if (
      existingOrg.length > 0 &&
      (existingOrg[0].id !== admin.orgId || existingOrg[0].slug !== admin.orgSlug)
    ) {
      throw new Error(`Conflict: organization ${admin.orgId}/${admin.orgSlug} mismatch.`);
    }

    if (existingByEmail.length === 0) {
      const pw = await promptHidden(`Enter password for ${admin.label} (${admin.email}): `);
      if (pw.length < 8) {
        throw new Error("Password must be at least 8 characters.");
      }
      const passwordHash = await hashPasswordViaStep11Kdf(pw, kdfSecret);

      await queryD1(
        cf,
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 1, ?, ?)`,
        [admin.userId, admin.name, admin.email, now, now],
      );
      await queryD1(
        cf,
        `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt")
         VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
        [crypto.randomUUID(), admin.userId, admin.userId, passwordHash, now, now],
      );
      console.log(`Provisioned user + credential account for ${admin.email} (${admin.userId})`);
    } else {
      console.log(`User already exists for ${admin.email} (${admin.userId}); skipping user/account insert.`);
    }

    if (existingOrg.length === 0) {
      await queryD1(
        cf,
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
        [admin.orgId, admin.orgName, admin.orgSlug, now],
      );
      console.log(`Provisioned organization ${admin.orgName} (${admin.orgId})`);
    }

    const existingMember = await queryD1(
      cf,
      `SELECT id, role FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1`,
      [admin.orgId, admin.userId],
    );
    if (existingMember.length === 0) {
      await queryD1(
        cf,
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, 'admin', ?)`,
        [crypto.randomUUID(), admin.orgId, admin.userId, now],
      );
      console.log(`Provisioned admin membership for ${admin.email} in ${admin.orgId}`);
    } else if (existingMember[0].role !== "admin") {
      throw new Error(`Conflict: member role for ${admin.email} is ${existingMember[0].role}, expected admin.`);
    }

    const existingTenant = await queryD1(
      cf,
      `SELECT org_id, tier, database_binding, status FROM "tenants" WHERE org_id = ? LIMIT 1`,
      [admin.orgId],
    );
    if (existingTenant.length === 0) {
      await queryD1(
        cf,
        `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "status", "created_at", "updated_at")
         VALUES (?, ?, ?, 'active', ?, ?)`,
        [admin.orgId, admin.tier, admin.databaseBinding, now, now],
      );
      console.log(`Provisioned tenant mapping ${admin.orgId} -> ${admin.tier} (${admin.databaseBinding})`);
    } else if (
      existingTenant[0].tier !== admin.tier ||
      existingTenant[0].database_binding !== admin.databaseBinding
    ) {
      throw new Error(`Conflict: tenant routing mismatch for ${admin.orgId}.`);
    }
  }

  const summary = await queryD1(
    cf,
    `SELECT u.id AS user_id, u.email, m.organizationId AS org_id, o.name AS org_name, m.role, t.tier, t.database_binding, t.status
     FROM "user" u
     JOIN "member" m ON m."userId" = u.id
     JOIN "organization" o ON o.id = m."organizationId"
     JOIN "tenants" t ON t.org_id = o.id
     ORDER BY t.tier, u.email`,
  );
  console.log(`Verified Step 18 (${TARGET.envName}) D1 admin identities:`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Provisioning failed");
  process.exit(1);
});
