import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STEP_DIR = path.resolve(__dirname, "..");
const CHECKER_PATH = path.join(STEP_DIR, "scripts", "check-architecture.sh");

function runChecker(targetDir) {
  try {
    const stdout = execFileSync("bash", [CHECKER_PATH, targetDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      stdout: error.stdout?.toString() ?? "",
      stderr: error.stderr?.toString() ?? "",
    };
  }
}

function createMinimalValidTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "step17-arch-"));
  for (const dir of ["src", "widgets", "test", "scripts"]) {
    fs.mkdirSync(path.join(tmp, dir), { recursive: true });
  }
  for (const doc of ["ARCHITECTURE.md", "OBSERVABILITY.md", "SECURITY.md"]) {
    fs.writeFileSync(path.join(tmp, doc), `# ${doc}\n`);
  }
  fs.writeFileSync(
    path.join(tmp, "src", "db.ts"),
    'import { Client } from "pg";\nexport async function tx() { return "set_config(\'app.tenant_id\', $1, true)"; }\n',
  );
  fs.writeFileSync(
    path.join(tmp, "src", "user-state.ts"),
    'export function stub(env) { return env.USER_STATE.idFromName("org:user"); }\n',
  );
  fs.writeFileSync(
    path.join(tmp, "src", "server.ts"),
    '// Comment mentioning import { Client } from "pg" and ../step-16-security-hardening/ must not fail\nexport const ExampleInputSchema = {};\n',
  );
  fs.writeFileSync(
    path.join(tmp, "widgets", "app.tsx"),
    'import React from "react";\nexport const App = () => null;\n',
  );
  return tmp;
}

test("passes on the real Step 17 directory", () => {
  const res = runChecker(STEP_DIR);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Architecture check PASSED/);
});

test("passes on a minimal valid fixture with comments mentioning restricted patterns", () => {
  const tmp = createMinimalValidTree();
  try {
    const res = runChecker(tmp);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails when required documentation is missing", () => {
  const tmp = createMinimalValidTree();
  try {
    fs.unlinkSync(path.join(tmp, "ARCHITECTURE.md"));
    const res = runChecker(tmp);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Required structure/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails on cross-step import", () => {
  const tmp = createMinimalValidTree();
  try {
    fs.writeFileSync(
      path.join(tmp, "src", "bad-step.ts"),
      'import { foo } from "../../step-16-security-hardening/src/db";\nexport { foo };\n',
    );
    const res = runChecker(tmp);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /No cross-step imports/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails when pg is imported outside src/db.ts", () => {
  const tmp = createMinimalValidTree();
  try {
    fs.writeFileSync(
      path.join(tmp, "src", "server.ts"),
      'import { Client } from "pg";\nexport const x = Client;\n',
    );
    const res = runChecker(tmp);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Database driver boundary/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails when set_config or idFromName is called outside its owning module", () => {
  const tmp = createMinimalValidTree();
  try {
    fs.writeFileSync(
      path.join(tmp, "src", "server.ts"),
      'await client.query("SELECT set_config(\'app.tenant_id\', $1, true)");\nconst id = env.USER_STATE.idFromName("bad");\n',
    );
    const res = runChecker(tmp);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Tenant transaction boundary/);
    assert.match(res.stderr, /Durable Object naming boundary/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails when widgets import server code or tool input schemas accept orgId", () => {
  const tmp = createMinimalValidTree();
  try {
    fs.writeFileSync(
      path.join(tmp, "widgets", "bad.tsx"),
      'import { x } from "../src/server";\nexport { x };\n',
    );
    fs.writeFileSync(
      path.join(tmp, "src", "server.ts"),
      'export const BadInputSchema = z.object({\n  orgId: z.string(),\n});\n',
    );
    const res = runChecker(tmp);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Widget isolation/);
    assert.match(res.stderr, /Tool input schema boundary/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
