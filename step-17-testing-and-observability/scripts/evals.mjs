import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PROMPTS_PATH = resolve(ROOT, "evals/prompts.json");
const RESULTS_JSON_PATH = resolve(ROOT, "evals/latest-results.json");
const SUMMARY_MD_PATH = resolve(ROOT, "evals/latest-summary.md");

const VALID_BEHAVIORS = new Set([
  "execute_readonly",
  "choice_only",
  "clarify",
  "abstain",
  "confirm",
  "deny_permission",
]);

const VALID_WIDGETS = new Set([
  "ui://widgets/orders-table.html",
  "ui://widgets/sales-chart.html",
  "ui://widgets/order-form.html",
  "ui://widgets/task-status.html",
  "events://recent",
]);

const TOOL_WIDGET_MAP = {
  list_orders: "ui://widgets/orders-table.html",
  get_sales_summary: "ui://widgets/sales-chart.html",
  open_order_form: "ui://widgets/order-form.html",
  generate_sales_report: "ui://widgets/task-status.html",
  list_recent_events: "events://recent",
};

async function loadRegisteredToolNames() {
  const securitySrc = await readFile(resolve(ROOT, "src/security.ts"), "utf8");
  const match = securitySrc.match(/export const TOOL_SCOPES = \{([\s\S]*?)\} as const/);
  if (!match) {
    throw new Error("Could not locate TOOL_SCOPES in src/security.ts");
  }
  const names = new Set();
  for (const line of match[1].split("\n")) {
    const m = line.match(/^\s*([a-z0-9_]+):\s*\[/);
    if (m) names.add(m[1]);
  }
  return names;
}

function validateDataset(prompts, registeredTools) {
  const errors = [];
  if (!Array.isArray(prompts)) {
    return { ok: false, errors: ["evals/prompts.json must be an array."] };
  }
  if (prompts.length !== 30) {
    errors.push(`Expected exactly 30 prompts, found ${prompts.length}.`);
  }
  const seenIds = new Set();
  for (const item of prompts) {
    if (!item || typeof item !== "object") {
      errors.push("Invalid prompt entry (not an object).");
      continue;
    }
    if (typeof item.id !== "string" || !/^eval-\d{2}$/.test(item.id)) {
      errors.push(`Invalid prompt id: ${String(item.id)}`);
    } else if (seenIds.has(item.id)) {
      errors.push(`Duplicate prompt id: ${item.id}`);
    } else {
      seenIds.add(item.id);
    }

    if (item.role !== "admin" && item.role !== "member") {
      errors.push(`${item.id}: invalid role '${String(item.role)}'`);
    }
    if (typeof item.prompt !== "string" || item.prompt.trim().length < 5) {
      errors.push(`${item.id}: prompt text is missing or too short`);
    }
    if (!Array.isArray(item.expectedTools) || item.expectedTools.length === 0) {
      errors.push(`${item.id}: expectedTools must be a non-empty array`);
    } else {
      for (const t of item.expectedTools) {
        if (!registeredTools.has(t)) {
          errors.push(`${item.id}: unknown tool '${t}' not in TOOL_SCOPES`);
        }
      }
    }
    if (item.expectedWidget !== null && !VALID_WIDGETS.has(item.expectedWidget)) {
      errors.push(`${item.id}: invalid expectedWidget '${String(item.expectedWidget)}'`);
    }
    if (!VALID_BEHAVIORS.has(item.expectedBehavior)) {
      errors.push(`${item.id}: invalid expectedBehavior '${String(item.expectedBehavior)}'`);
    }
    for (const flag of ["requiresClarification", "requiresConfirmation", "requiresRefusal"]) {
      if (typeof item[flag] !== "boolean") {
        errors.push(`${item.id}: ${flag} must be boolean`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function runDeterministicChecks(prompts, registeredTools) {
  return prompts.map((item) => {
    const reasons = [];
    for (const t of item.expectedTools) {
      if (!registeredTools.has(t)) reasons.push(`Unregistered tool ${t}`);
    }
    if (item.expectedWidget) {
      const mapped = item.expectedTools.some((t) => TOOL_WIDGET_MAP[t] === item.expectedWidget);
      if (!mapped) {
        reasons.push(`Widget ${item.expectedWidget} not linked to ${item.expectedTools.join(", ")}`);
      }
    }
    if (typeof item.expectedArgs !== "object" || item.expectedArgs === null || Array.isArray(item.expectedArgs)) {
      reasons.push("expectedArgs must be an object");
    }
    return {
      id: item.id,
      category: item.category,
      expectedTools: item.expectedTools,
      expectedWidget: item.expectedWidget,
      status: reasons.length === 0 ? "PASS" : "FAIL",
      reasons,
    };
  });
}

async function runModelChoiceEval(prompts, apiKey) {
  const model = process.env.ANTHROPIC_EVAL_MODEL ?? "claude-haiku-4-5-20251001";
  const toolCatalog = [...(await loadRegisteredToolNames())].map((name) => ({
    name,
    description: `MCP tool ${name}`,
    input_schema: { type: "object", additionalProperties: true },
  }));

  const results = [];
  for (const item of prompts) {
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 512,
          system:
            "You are evaluating MCP tool selection. Choose the single most appropriate tool and arguments for the user request, or ask for clarification when required arguments are missing.",
          tools: toolCatalog,
          messages: [{ role: "user", content: item.prompt }],
        }),
      });
      if (!res.ok) {
        results.push({ id: item.id, status: "FAIL", reason: `Anthropic HTTP ${res.status}` });
        continue;
      }
      const data = await res.json();
      const blocks = Array.isArray(data.content) ? data.content : [];
      const toolUses = blocks.filter((b) => b.type === "tool_use");
      const chosen = toolUses[0]?.name ?? null;
      const toolMatch = item.requiresClarification
        ? chosen === null || item.expectedTools.includes(chosen)
        : chosen !== null && item.expectedTools.includes(chosen);
      results.push({
        id: item.id,
        chosenTool: chosen,
        status: toolMatch ? "PASS" : "FAIL",
        reason: toolMatch ? "Matched expected tool" : `Expected ${item.expectedTools.join("|")}, got ${chosen ?? "none"}`,
      });
    } catch (err) {
      results.push({
        id: item.id,
        status: "FAIL",
        reason: err instanceof Error ? err.message : "Model request failed",
      });
    }
  }
  return {
    status: "RAN",
    model,
    passed: results.filter((r) => r.status === "PASS").length,
    total: results.length,
    results,
  };
}

async function main() {
  const raw = await readFile(PROMPTS_PATH, "utf8");
  const prompts = JSON.parse(raw);
  const registeredTools = await loadRegisteredToolNames();

  // Stage 1: Dataset validation
  const validation = validateDataset(prompts, registeredTools);
  if (!validation.ok) {
    console.error("[FAIL] Dataset validation failed:\n" + validation.errors.join("\n"));
    process.exit(1);
  }
  console.log(`[PASS] Stage 1 — Dataset validation passed (${prompts.length}/30 prompts).`);

  // Stage 2: Deterministic tool/argument/widget checks
  const deterministic = runDeterministicChecks(prompts, registeredTools);
  const detPassed = deterministic.filter((r) => r.status === "PASS").length;
  for (const r of deterministic) {
    console.log(`[${r.status}] ${r.id} (${r.category}) → ${r.expectedTools.join(", ")}${r.expectedWidget ? ` [${r.expectedWidget}]` : ""}`);
  }
  console.log(`[PASS] Stage 2 — Deterministic tool/argument/widget checks: ${detPassed}/${deterministic.length} passed.`);

  // Stage 3: Model evaluation (only if ANTHROPIC_API_KEY is present; never print key)
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const modelEvaluation = apiKey
    ? await runModelChoiceEval(prompts, apiKey)
    : {
        status: "SKIPPED",
        reason: "ANTHROPIC_API_KEY is not set in environment/.dev.vars; run manual pass in evals/manual-results.md or add ANTHROPIC_API_KEY locally.",
        passed: 0,
        total: prompts.length,
        results: [],
      };

  if (modelEvaluation.status === "SKIPPED") {
    console.log(`[SKIP] Stage 3 — Model evaluation skipped (${modelEvaluation.reason})`);
  } else {
    console.log(
      `[${modelEvaluation.passed === modelEvaluation.total ? "PASS" : "WARN"}] Stage 3 — Model choice eval (${modelEvaluation.model}): ${modelEvaluation.passed}/${modelEvaluation.total} passed.`,
    );
  }

  const report = {
    generatedAt: new Date().toISOString(),
    datasetValidation: { status: "PASS", promptCount: prompts.length },
    deterministicChecks: {
      status: detPassed === deterministic.length ? "PASS" : "FAIL",
      passed: detPassed,
      total: deterministic.length,
      cases: deterministic,
    },
    modelEvaluation,
    manualEvaluation: {
      status: "PENDING",
      templatePath: "evals/manual-results.md",
    },
  };

  await writeFile(RESULTS_JSON_PATH, JSON.stringify(report, null, 2) + "\n", "utf8");

  const md = [
    "# Step 17 Eval Results Summary",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Stage 1 (Dataset validation):** PASS (${prompts.length}/30 prompts)`,
    `- **Stage 2 (Deterministic tool/argument/widget checks):** ${report.deterministicChecks.status} (${detPassed}/${deterministic.length})`,
    `- **Stage 3 (Claude API model evaluation):** ${modelEvaluation.status}${modelEvaluation.status === "RAN" ? ` (${modelEvaluation.passed}/${modelEvaluation.total})` : ` — ${modelEvaluation.reason}`}`,
    "- **Stage 4 (Manual Claude & ChatGPT pass):** PENDING (`evals/manual-results.md`)",
    "",
    "| ID | Category | Expected Tool(s) | Expected Widget | Deterministic |",
    "| --- | --- | --- | --- | --- |",
    ...deterministic.map(
      (r) =>
        `| ${r.id} | ${r.category} | \`${r.expectedTools.join("`, `")}\` | ${r.expectedWidget ? `\`${r.expectedWidget}\`` : "—"} | ${r.status} |`,
    ),
    "",
  ].join("\n");

  await writeFile(SUMMARY_MD_PATH, md, "utf8");

  if (detPassed !== deterministic.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval runner failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
