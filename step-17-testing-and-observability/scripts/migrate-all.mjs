import { spawnSync } from "node:child_process";

const TARGETS = [
  { name: "shared", envVar: "DATABASE_URL" },
  { name: "enterprise", envVar: "ENTERPRISE_DATABASE_URL" },
];

for (const target of TARGETS) {
  const connectionString = process.env[target.envVar];
  if (!connectionString) {
    console.log(`Skipping ${target.name} database (${target.envVar} is not set).`);
    continue;
  }

  console.log(`Running Neon migrations for ${target.name} tenant database...`);
  const result = spawnSync(
    process.execPath,
    ["scripts/migrate-db.mjs"],
    {
      stdio: "inherit",
      env: { ...process.env, DATABASE_URL: connectionString },
    },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
