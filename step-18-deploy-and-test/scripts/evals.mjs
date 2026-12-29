import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_TOOL_LIST_PAGES = 50;
const MCP_PROTOCOL_VERSION = "2026-07-28";
const EVAL_CLIENT_INFO = { name: "step-18-eval-gate", version: "1.0.0" };
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GEMINI_REQUEST_DELAY_MS = 4500;
const GEMINI_MAX_RETRIES = 3; // 4 total attempts per evaluation
const GEMINI_RETRY_BASE_DELAY_MS = 1000;
const GEMINI_MAX_RETRY_DELAY_MS = 60_000; // upper bound for backoff and Retry-After waits
const RETRYABLE_GEMINI_STATUSES = new Set([429, 503]);
const ROOT = resolve(import.meta.dirname ?? ".", "..");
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

function parseCliArgs(argv) {
  const args = {
    validateOnly: false,
    mcpUrl: process.env.MCP_EVAL_URL?.trim() || null,
    minPassRate: parseOptionalNumber(process.env.EVAL_MIN_PASS_RATE),
    minPass: parseOptionalInteger(process.env.EVAL_MIN_PASS),
    baselinePath: process.env.EVAL_BASELINE_PATH?.trim() || null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--validate-only") {
      args.validateOnly = true;
    } else if (token === "--mcp-url" && argv[i + 1]) {
      args.mcpUrl = argv[++i].trim();
    } else if (token === "--min-pass-rate" && argv[i + 1]) {
      args.minPassRate = parseOptionalNumber(argv[++i]);
    } else if (token === "--min-pass" && argv[i + 1]) {
      args.minPass = parseOptionalInteger(argv[++i]);
    } else if (token === "--baseline" && argv[i + 1]) {
      args.baselinePath = argv[++i].trim();
    } else {
      throw new Error(`Unknown or incomplete argument: ${token}`);
    }
  }

  if (args.minPassRate !== null && (args.minPassRate <= 0 || args.minPassRate > 1)) {
    throw new Error("--min-pass-rate must be greater than 0 and at most 1.");
  }
  if (args.minPass !== null && args.minPass <= 0) {
    throw new Error("--min-pass must be a positive integer.");
  }
  return args;
}

function parseOptionalNumber(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) throw new Error(`Invalid numeric value: ${String(value)}`);
  return num;
}

function parseOptionalInteger(value) {
  const num = parseOptionalNumber(value);
  if (num === null) return null;
  if (!Number.isInteger(num)) throw new Error(`Expected integer value: ${String(value)}`);
  return num;
}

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

export async function parseMcpJsonOrSse(response, expectedId = undefined) {
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");
    if (dataLines.length === 0) {
      throw new Error("MCP SSE response contained no JSON-RPC data events.");
    }
    const parsedEvents = [];
    for (const line of dataLines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Ignore unrelated non-JSON SSE data frames.
        continue;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedEvents.push(parsed);
      }
    }
    if (expectedId !== undefined) {
      const matched = parsedEvents.find((event) => event.id === expectedId);
      if (!matched) {
        throw new Error(`MCP SSE response did not contain JSON-RPC id ${String(expectedId)}.`);
      }
      return matched;
    }
    const responseEvent = parsedEvents.find((event) => Object.prototype.hasOwnProperty.call(event, "id"));
    if (!responseEvent) {
      throw new Error("MCP SSE response contained no JSON-RPC response object.");
    }
    return responseEvent;
  }

  const parsed = JSON.parse(text);
  if (expectedId !== undefined && (!parsed || typeof parsed !== "object" || parsed.id !== expectedId)) {
    throw new Error(`MCP JSON response id mismatch (expected ${String(expectedId)}).`);
  }
  return parsed;
}

async function postMcpRpc(mcpUrl, bearerToken, sessionId, payload, fetcher = fetch) {
  const headers = {
    authorization: `Bearer ${bearerToken}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
  if (payload.id !== undefined && typeof payload.method === "string") {
    headers["mcp-method"] = payload.method;
  }
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const response = await fetcher(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Staging MCP RPC ${payload.method} failed with HTTP ${response.status}.`);
  }
  return {
    sessionId: response.headers.get("mcp-session-id") ?? sessionId,
    body: payload.id === undefined ? null : await parseMcpJsonOrSse(response, payload.id),
  };
}

/**
 * Fetches live tool definitions (`name`, `description`, `inputSchema`) from the
 * staging MCP server using the stateless 2026-07-28 Streamable HTTP wire format
 * (matching scripts/verify-live.mjs), following `nextCursor` pagination with
 * cycle protection. Never falls back to hardcoded stub descriptions.
 */
export async function fetchLiveMcpToolCatalog(mcpUrl, bearerToken, fetcher = fetch) {
  const parsedUrl = new URL(mcpUrl);
  if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost") {
    throw new Error("MCP_EVAL_URL must use HTTPS (or loopback HTTP for local testing).");
  }

  const modernMeta = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": EVAL_CLIENT_INFO,
    "io.modelcontextprotocol/clientCapabilities": {},
  };

  const allTools = [];
  const seenCursors = new Set();
  const seenToolNames = new Set();
  let sessionId = null;
  let cursor = undefined;
  let requestId = 1;

  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    const listed = await postMcpRpc(
      mcpUrl,
      bearerToken,
      sessionId,
      {
        jsonrpc: "2.0",
        id: requestId++,
        method: "tools/list",
        params: {
          ...(cursor === undefined ? {} : { cursor }),
          _meta: modernMeta,
        },
      },
      fetcher,
    );
    sessionId = listed.sessionId;
    if (listed.body?.error) {
      throw new Error(`Staging MCP tools/list failed: ${listed.body.error.message ?? "unknown error"}`);
    }
    const result = listed.body?.result;
    if (!result || typeof result !== "object" || !Array.isArray(result.tools)) {
      throw new Error("Staging MCP tools/list returned a malformed result payload.");
    }
    for (const tool of result.tools) {
      if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || tool.name.trim().length === 0) {
        throw new Error("Staging MCP tools/list returned a tool entry without a valid name.");
      }
      if (!seenToolNames.has(tool.name)) {
        seenToolNames.add(tool.name);
        allTools.push({
          name: tool.name,
          description:
            typeof tool.description === "string" && tool.description.trim().length > 0
              ? tool.description
              : `${tool.name} (description missing from staging tools/list)`,
          input_schema:
            tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
              ? tool.inputSchema
              : { type: "object", additionalProperties: true },
        });
      }
    }

    const nextCursor = result.nextCursor;
    if (nextCursor === undefined || nextCursor === null || nextCursor === "") {
      break;
    }
    if (typeof nextCursor !== "string") {
      throw new Error("Staging MCP tools/list returned a non-string nextCursor.");
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(`Staging MCP tools/list cursor loop detected for cursor "${nextCursor}".`);
    }
    if (page === MAX_TOOL_LIST_PAGES - 1) {
      throw new Error(`Staging MCP tools/list exceeded max page limit (${MAX_TOOL_LIST_PAGES}).`);
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (allTools.length === 0) {
    throw new Error("Staging MCP tools/list returned no tools.");
  }
  return allTools;
}

export async function resolveMinimumPassThreshold(args, totalPrompts, readText = (p) => readFile(p, "utf8")) {
  if (!Number.isInteger(totalPrompts) || totalPrompts <= 0) {
    throw new Error("Eval prompt count must be a positive integer.");
  }
  const thresholds = [];
  if (args.minPass !== null) {
    if (args.minPass <= 0 || args.minPass > totalPrompts) {
      throw new Error(`--min-pass must be between 1 and ${totalPrompts}.`);
    }
    thresholds.push({ source: "min-pass", required: args.minPass });
  }
  if (args.minPassRate !== null) {
    if (args.minPassRate <= 0 || args.minPassRate > 1) {
      throw new Error("--min-pass-rate must be greater than 0 and at most 1.");
    }
    thresholds.push({
      source: `min-pass-rate(${args.minPassRate})`,
      required: Math.max(1, Math.ceil(args.minPassRate * totalPrompts)),
    });
  }
  if (args.baselinePath) {
    const baseline = JSON.parse(await readText(resolve(ROOT, args.baselinePath)));
    const baselinePassed = baseline?.modelEvaluation?.passed;
    if (
      typeof baselinePassed !== "number" ||
      !Number.isInteger(baselinePassed) ||
      baselinePassed <= 0 ||
      baselinePassed > totalPrompts
    ) {
      throw new Error(
        `Baseline file ${args.baselinePath} must contain integer modelEvaluation.passed between 1 and ${totalPrompts}.`,
      );
    }
    thresholds.push({ source: `baseline(${args.baselinePath})`, required: baselinePassed });
  }
  if (thresholds.length === 0) {
    return { source: "default(1.0)", required: totalPrompts };
  }
  return thresholds.reduce((strictest, current) =>
    current.required > strictest.required ? current : strictest,
  );
}

function redactSecret(text, secret) {
  if (!secret || typeof text !== "string") return text;
  return text.split(secret).join("[REDACTED]");
}

function resolveGeminiRequestDelayMs(rawValue = process.env.GEMINI_REQUEST_DELAY_MS) {
  if (rawValue === undefined || rawValue === null) return DEFAULT_GEMINI_REQUEST_DELAY_MS;
  if (typeof rawValue === "number") {
    if (!Number.isFinite(rawValue) || !Number.isInteger(rawValue) || rawValue < 0) {
      throw new Error(
        `Invalid GEMINI_REQUEST_DELAY_MS '${String(rawValue)}': must be a non-negative integer (milliseconds).`,
      );
    }
    return rawValue;
  }
  const trimmed = String(rawValue).trim();
  if (trimmed === "") return DEFAULT_GEMINI_REQUEST_DELAY_MS;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid GEMINI_REQUEST_DELAY_MS '${trimmed}': must be a non-negative integer (milliseconds).`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      `Invalid GEMINI_REQUEST_DELAY_MS '${trimmed}': must be a non-negative finite integer (milliseconds).`,
    );
  }
  return parsed;
}

function parseRetryAfterMs(
  headerValue,
  nowMs = Date.now(),
  maxDelayMs = GEMINI_MAX_RETRY_DELAY_MS,
) {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (trimmed === "") return null;

  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(maxDelayMs, Math.max(0, Math.ceil(seconds * 1000)));
  }

  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.min(maxDelayMs, Math.max(0, targetMs - nowMs));
}

function computeRetryDelayMs(
  attemptIndex,
  retryAfterHeader,
  nowMs,
  baseDelayMs = GEMINI_RETRY_BASE_DELAY_MS,
  maxDelayMs = GEMINI_MAX_RETRY_DELAY_MS,
) {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs, maxDelayMs);
  if (retryAfterMs !== null) return retryAfterMs;
  return Math.min(maxDelayMs, baseDelayMs * 2 ** attemptIndex);
}

const defaultSleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export async function runModelChoiceEval(
  prompts,
  apiKey,
  toolCatalog,
  mcpUrl,
  options = {},
) {
  const model = (options.model ?? process.env.GEMINI_MODEL)?.trim() || DEFAULT_GEMINI_MODEL;
  const fetcher = options.fetcher ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const requestDelayMs = resolveGeminiRequestDelayMs(
    options.requestDelayMs !== undefined ? options.requestDelayMs : process.env.GEMINI_REQUEST_DELAY_MS,
  );
  const maxRetries = options.maxRetries ?? GEMINI_MAX_RETRIES;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? GEMINI_RETRY_BASE_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? GEMINI_MAX_RETRY_DELAY_MS;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const functionDeclarations = toolCatalog.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.input_schema,
  }));

  const results = [];
  for (let i = 0; i < prompts.length; i += 1) {
    const item = prompts[i];
    if (i > 0 && requestDelayMs > 0) {
      await sleep(requestDelayMs);
    }

    const body = JSON.stringify({
      systemInstruction: {
        parts: [
          {
            text: "You are evaluating MCP tool selection. Choose the single most appropriate tool and arguments for the user request, or ask for clarification when required arguments are missing.",
          },
        ],
      },
      tools: [{ functionDeclarations }],
      contents: [{ role: "user", parts: [{ text: item.prompt }] }],
      generationConfig: {
        maxOutputTokens: 512,
        temperature: 0,
      },
    });

    try {
      let res;
      let attempts = 0;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        attempts = attempt + 1;
        res = await fetcher(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body,
        });
        if (RETRYABLE_GEMINI_STATUSES.has(res.status) && attempt < maxRetries) {
          const retryAfter = res.headers?.get?.("retry-after") ?? null;
          await res.body?.cancel?.().catch(() => {});
          const waitMs = computeRetryDelayMs(
            attempt,
            retryAfter,
            now(),
            baseRetryDelayMs,
            maxRetryDelayMs,
          );
          await sleep(waitMs);
          continue;
        }
        break;
      }

      if (!res.ok) {
        const retrySuffix =
          RETRYABLE_GEMINI_STATUSES.has(res.status) && attempts > 1
            ? ` (after ${attempts - 1} retries)`
            : "";
        results.push({
          id: item.id,
          status: "FAIL",
          attempts,
          reason: `Gemini HTTP ${res.status}${retrySuffix}`,
        });
        continue;
      }
      const data = await res.json();
      const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
      const parts = Array.isArray(candidates[0]?.content?.parts) ? candidates[0].content.parts : [];
      const functionCalls = parts.filter(
        (part) => part?.functionCall && typeof part.functionCall.name === "string",
      );
      const chosen = functionCalls[0]?.functionCall?.name ?? null;
      const toolMatch = item.requiresClarification
        ? chosen === null || item.expectedTools.includes(chosen)
        : chosen !== null && item.expectedTools.includes(chosen);
      results.push({
        id: item.id,
        chosenTool: chosen,
        status: toolMatch ? "PASS" : "FAIL",
        attempts,
        reason: toolMatch
          ? "Matched expected tool"
          : `Expected ${item.expectedTools.join("|")}, got ${chosen ?? "none"}`,
      });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : "Model request failed";
      results.push({
        id: item.id,
        status: "FAIL",
        reason: redactSecret(rawMessage, apiKey),
      });
    }
  }
  return {
    status: "RAN",
    provider: "gemini",
    model,
    toolSource: mcpUrl,
    toolCount: toolCatalog.length,
    requestDelayMs,
    maxRetries,
    passed: results.filter((r) => r.status === "PASS").length,
    total: results.length,
    results,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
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

  // Stage 3: Live staging model evaluation gate (skipped strictly on --validate-only or missing key)
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const bearerToken = process.env.MCP_EVAL_BEARER_TOKEN?.trim();
  const threshold = await resolveMinimumPassThreshold(args, prompts.length);
  let modelEvaluation;
  let gateFailed = false;

  if (args.validateOnly) {
    modelEvaluation = {
      status: "SKIPPED",
      reason: "--validate-only requested; live Stage 3 model evaluation skipped.",
      passed: 0,
      total: prompts.length,
      requiredToPass: threshold.required,
      thresholdSource: threshold.source,
      results: [],
    };
    console.log(`[SKIP] Stage 3 — ${modelEvaluation.reason}`);
  } else if (!apiKey) {
    modelEvaluation = {
      status: "SKIPPED",
      reason: "GEMINI_API_KEY is not set in environment/.dev.vars; run manual pass in evals/manual-results.md or provide GEMINI_API_KEY + staging MCP credentials.",
      passed: 0,
      total: prompts.length,
      requiredToPass: threshold.required,
      thresholdSource: threshold.source,
      results: [],
    };
    console.log(`[SKIP] Stage 3 — Model evaluation skipped (${modelEvaluation.reason})`);
  } else {
    if (!args.mcpUrl || !bearerToken) {
      console.error(
        "[FAIL] Stage 3 requires live staging tool definitions: set --mcp-url (or MCP_EVAL_URL) and MCP_EVAL_BEARER_TOKEN.",
      );
      process.exit(1);
    }
    const toolCatalog = await fetchLiveMcpToolCatalog(args.mcpUrl, bearerToken);
    modelEvaluation = await runModelChoiceEval(prompts, apiKey, toolCatalog, args.mcpUrl);
    modelEvaluation.requiredToPass = threshold.required;
    modelEvaluation.thresholdSource = threshold.source;
    modelEvaluation.gatePassed = modelEvaluation.passed >= threshold.required;
    gateFailed = !modelEvaluation.gatePassed;

    console.log(
      `[${gateFailed ? "FAIL" : "PASS"}] Stage 3 — Model choice eval (${modelEvaluation.model}, ${modelEvaluation.toolCount} live tools): ${modelEvaluation.passed}/${modelEvaluation.total} passed (required >= ${threshold.required} from ${threshold.source}).`,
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
    "# Step 18 Eval Results Summary",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Stage 1 (Dataset validation):** PASS (${prompts.length}/30 prompts)`,
    `- **Stage 2 (Deterministic tool/argument/widget checks):** ${report.deterministicChecks.status} (${detPassed}/${deterministic.length})`,
    `- **Stage 3 (Gemini API model evaluation):** ${modelEvaluation.status}${modelEvaluation.status === "RAN" ? ` (${modelEvaluation.model}: ${modelEvaluation.passed}/${modelEvaluation.total}, required >= ${modelEvaluation.requiredToPass}, gate ${modelEvaluation.gatePassed ? "PASS" : "FAIL"})` : ` — ${modelEvaluation.reason}`}`,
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

  if (detPassed !== deterministic.length || gateFailed) {
    process.exit(1);
  }
}

export { DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_REQUEST_DELAY_MS, GEMINI_MAX_RETRIES, GEMINI_MAX_RETRY_DELAY_MS, parseCliArgs, parseRetryAfterMs, resolveGeminiRequestDelayMs };

const isEntrypoint =
  Boolean(process.argv?.[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error("Eval runner failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
