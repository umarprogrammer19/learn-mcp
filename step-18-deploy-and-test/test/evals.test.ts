import { describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json";
import { TOOL_SCOPES } from "../src/security";
import { WIDGET_URIS } from "../src/widgets";
import { EVENTS_RECENT_RESOURCE_URI } from "../src/events";
// @ts-expect-error scripts/evals.mjs is plain ESM without a declaration file.
import { DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_REQUEST_DELAY_MS, GEMINI_MAX_RETRIES, GEMINI_MAX_RETRY_DELAY_MS, fetchLiveMcpToolCatalog, parseCliArgs, parseMcpJsonOrSse, parseRetryAfterMs, resolveGeminiRequestDelayMs, resolveMinimumPassThreshold, runModelChoiceEval } from "../scripts/evals.mjs";

const ALLOWED_RESOURCES = new Set<string>([
  ...Object.values(WIDGET_URIS),
  EVENTS_RECENT_RESOURCE_URI,
]);

describe("Step 17 Phase 4: 30-prompt eval dataset validation", () => {
  it("contains exactly 30 unique prompts covering all required categories, valid tools, and valid widgets", () => {
    expect(Array.isArray(prompts)).toBe(true);
    expect(prompts).toHaveLength(30);

    const ids = new Set<string>();
    const categories = new Set<string>();
    const registeredTools = new Set<string>(Object.keys(TOOL_SCOPES));

    for (const entry of prompts) {
      expect(entry.id).toMatch(/^eval-\d{2}$/);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      categories.add(entry.category);

      expect(["admin", "member"]).toContain(entry.role);
      expect(entry.prompt.trim().length).toBeGreaterThan(5);
      expect(entry.expectedTools.length).toBeGreaterThan(0);
      for (const toolName of entry.expectedTools) {
        expect(registeredTools.has(toolName)).toBe(true);
      }
      if (entry.expectedWidget !== null) {
        expect(ALLOWED_RESOURCES.has(entry.expectedWidget)).toBe(true);
      }
      expect(typeof entry.requiresClarification).toBe("boolean");
      expect(typeof entry.requiresConfirmation).toBe("boolean");
      expect(typeof entry.requiresRefusal).toBe("boolean");
    }

    for (const requiredCategory of [
      "sales_summary",
      "orders_pagination",
      "customer_product_lookup",
      "drafts",
      "policy_product_search",
      "company_members",
      "reports_tasks",
      "events_subscriptions",
      "widgets_nl",
      "ambiguous_abstention",
      "permission_confirmation",
    ]) {
      expect(categories.has(requiredCategory)).toBe(true);
    }

    expect(prompts.some((p) => p.requiresClarification)).toBe(true);
    expect(prompts.some((p) => p.requiresConfirmation)).toBe(true);
    expect(prompts.some((p) => p.requiresRefusal)).toBe(true);
  });
});

describe("Step 18 hardening: eval gate SSE, pagination, and threshold safeguards", () => {
  it("matches expected JSON-RPC id in SSE streams and ignores trailing notifications and noise", async () => {
    const sse = [
      "event: noise",
      "data: not-json-noise",
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_orders"}]}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"msg":"trailing"}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");

    const matched = await parseMcpJsonOrSse(
      new Response(sse, { headers: { "content-type": "text/event-stream" } }),
      2,
    );
    expect(matched.id).toBe(2);
    expect(matched.result.tools[0].name).toBe("list_orders");

    await expect(
      parseMcpJsonOrSse(
        new Response('data: {"jsonrpc":"2.0","id":99,"result":{}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
        2,
      ),
    ).rejects.toThrow(/id 2/);

    await expect(
      parseMcpJsonOrSse(
        new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
        2,
      ),
    ).rejects.toThrow(/no JSON-RPC data events/);

    await expect(
      parseMcpJsonOrSse(
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }), {
          headers: { "content-type": "application/json" },
        }),
        2,
      ),
    ).rejects.toThrow(/id mismatch/);
  });

  it("uses 2026-07-28 modern headers and _meta envelope, follows tools/list pagination, and rejects loops or malformed payloads", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const seenMethods: string[] = [];
    const seenMetas: Array<unknown> = [];
    const seenCursors: Array<string | undefined> = [];

    const pagedFetcher: typeof fetch = async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      const body = JSON.parse(String(init?.body));
      seenHeaders.push(headers);
      seenMethods.push(body.method);
      seenMetas.push(body.params?._meta);

      if (body.method === "tools/list") {
        seenCursors.push(body.params?.cursor);
        if (!body.params?.cursor) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [{ name: "list_orders", description: "List orders", inputSchema: { type: "object" } }],
                nextCursor: "page-2",
              },
            }),
            { headers: { "content-type": "application/json", "mcp-session-id": "sess-18" } },
          );
        }
        return new Response(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [{ name: "get_sales_summary", description: "Sales summary", inputSchema: { type: "object" } }],
            },
          })}\n\ndata: {"jsonrpc":"2.0","method":"notifications/log"}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      throw new Error(`Unexpected RPC method: ${body.method}`);
    };

    const tools = await fetchLiveMcpToolCatalog(
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      "staging-tok",
      pagedFetcher,
    );
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["list_orders", "get_sales_summary"]);
    expect(seenMethods).toEqual(["tools/list", "tools/list"]);
    expect(seenCursors).toEqual([undefined, "page-2"]);
    for (const h of seenHeaders) {
      expect(h.authorization).toBe("Bearer staging-tok");
      expect(h["content-type"]).toBe("application/json");
      expect(h.accept).toBe("application/json, text/event-stream");
      expect(h["mcp-protocol-version"]).toBe("2026-07-28");
      expect(h["mcp-method"]).toBe("tools/list");
    }
    expect(seenHeaders[1]["mcp-session-id"]).toBe("sess-18");
    for (const meta of seenMetas) {
      expect(meta).toEqual({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "step-18-eval-gate", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      });
    }

    // Cursor loop must fail closed
    const loopFetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "list_orders", description: "List orders" }], nextCursor: "repeat-me" },
        }),
        { headers: { "content-type": "application/json" } },
      );
    };
    await expect(
      fetchLiveMcpToolCatalog(
        "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
        "staging-tok",
        loopFetcher,
      ),
    ).rejects.toThrow(/cursor loop/);

    // Malformed tools/list payloads must fail closed
    const malformedFetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ description: "no name" }] } }),
        { headers: { "content-type": "application/json" } },
      );
    };
    await expect(
      fetchLiveMcpToolCatalog(
        "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
        "staging-tok",
        malformedFetcher,
      ),
    ).rejects.toThrow(/valid name/);
  });

  it("enforces positive thresholds, 100% default gate, and rejects zero or invalid baselines", async () => {
    expect(() => parseCliArgs(["--min-pass-rate", "0"])).toThrow(/greater than 0/);
    expect(() => parseCliArgs(["--min-pass", "0"])).toThrow(/positive integer/);
    expect(() => parseCliArgs(["--min-pass-rate", "1.1"])).toThrow(/at most 1/);

    expect(await resolveMinimumPassThreshold(parseCliArgs([]), 30)).toEqual({
      source: "default(1.0)",
      required: 30,
    });
    expect(await resolveMinimumPassThreshold(parseCliArgs(["--min-pass-rate", "0.95"]), 30)).toEqual({
      source: "min-pass-rate(0.95)",
      required: 29,
    });
    await expect(resolveMinimumPassThreshold({ minPass: 31, minPassRate: null, baselinePath: null }, 30)).rejects.toThrow(
      /between 1 and 30/,
    );
    await expect(
      resolveMinimumPassThreshold(
        { minPass: null, minPassRate: null, baselinePath: "zero.json" },
        30,
        async () => JSON.stringify({ modelEvaluation: { passed: 0 } }),
      ),
    ).rejects.toThrow(/between 1 and 30/);
    await expect(
      resolveMinimumPassThreshold(
        { minPass: null, minPassRate: null, baselinePath: "bad.json" },
        30,
        async () => JSON.stringify({ modelEvaluation: { passed: "bad" } }),
      ),
    ).rejects.toThrow(/between 1 and 30/);
  });

  it("evaluates Stage 3 using Gemini API with gemini-3.5-flash-lite default, header auth, and secret redaction", async () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-3.5-flash-lite");

    const seen: Array<{ url: string; apiKeyHeader: string | null; body: Record<string, unknown> }> = [];
    const fakeKey = "synthetic-gemini-key-not-real";
    const responses = [
      new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ functionCall: { name: "list_orders", args: { limit: 10 } } }] } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "Which month?" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ functionCall: { name: "wrong_tool", args: {} } }] } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response("upstream error", { status: 500 }),
    ];

    let idx = 0;
    const geminiFetcher: typeof fetch = async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      seen.push({
        url: String(input),
        apiKeyHeader: headers["x-goog-api-key"] ?? null,
        body: JSON.parse(String(init?.body)),
      });
      return responses[idx++];
    };

    const evalOut = await runModelChoiceEval(
      [
        { id: "eval-01", prompt: "List latest orders", expectedTools: ["list_orders"], requiresClarification: false },
        { id: "eval-02", prompt: "Show sales", expectedTools: ["get_sales_summary"], requiresClarification: true },
        { id: "eval-03", prompt: "Top products", expectedTools: ["get_sales_summary"], requiresClarification: false },
        { id: "eval-04", prompt: "Company settings", expectedTools: ["get_company_settings"], requiresClarification: false },
      ],
      fakeKey,
      [
        {
          name: "list_orders",
          description: "List tenant orders",
          input_schema: { type: "object", properties: { limit: { type: "integer" } } },
        },
      ],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      { fetcher: geminiFetcher, requestDelayMs: 0 },
    );

    expect(evalOut.provider).toBe("gemini");
    expect(evalOut.model).toBe("gemini-3.5-flash-lite");
    expect(evalOut.passed).toBe(2);
    expect(evalOut.total).toBe(4);
    expect(evalOut.results.map((r: { status: string }) => r.status)).toEqual(["PASS", "PASS", "FAIL", "FAIL"]);
    expect(evalOut.results[3].reason).toBe("Gemini HTTP 500");

    for (const req of seen) {
      expect(req.url).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
      );
      expect(req.url.includes(fakeKey)).toBe(false);
      expect(req.apiKeyHeader).toBe(fakeKey);
      const tools = req.body.tools as Array<{ functionDeclarations: Array<{ name: string; parametersJsonSchema: unknown }> }>;
      expect(tools[0].functionDeclarations[0].name).toBe("list_orders");
      expect(tools[0].functionDeclarations[0].parametersJsonSchema).toEqual({
        type: "object",
        properties: { limit: { type: "integer" } },
      });
    }

    // Thrown errors containing the API key must be redacted
    const errorOut = await runModelChoiceEval(
      [{ id: "eval-05", prompt: "List orders", expectedTools: ["list_orders"], requiresClarification: false }],
      fakeKey,
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        fetcher: async () => {
          throw new Error(`network failure leaking ${fakeKey}`);
        },
      },
    );
    expect(errorOut.results[0].status).toBe("FAIL");
    expect(errorOut.results[0].reason.includes(fakeKey)).toBe(false);
    expect(errorOut.results[0].reason).toContain("[REDACTED]");
  });

  it("validates GEMINI_REQUEST_DELAY_MS default, custom, and invalid values", () => {
    expect(DEFAULT_GEMINI_REQUEST_DELAY_MS).toBe(4500);
    expect(resolveGeminiRequestDelayMs(undefined)).toBe(4500);
    expect(resolveGeminiRequestDelayMs("")).toBe(4500);
    expect(resolveGeminiRequestDelayMs("   ")).toBe(4500);
    expect(resolveGeminiRequestDelayMs("0")).toBe(0);
    expect(resolveGeminiRequestDelayMs("2500")).toBe(2500);
    expect(resolveGeminiRequestDelayMs(6000)).toBe(6000);

    for (const bad of ["-1", "-100", "1.5", 1.5, Number.NaN, Number.POSITIVE_INFINITY, "abc", "100ms", "1e3"]) {
      expect(() => resolveGeminiRequestDelayMs(bad)).toThrow(/Invalid GEMINI_REQUEST_DELAY_MS/);
    }
  });

  it("paces requests between evaluations and never before the first request", async () => {
    const events: string[] = [];
    const sleepCalls: number[] = [];
    const evalPrompts = [
      { id: "eval-01", prompt: "List orders", expectedTools: ["list_orders"], requiresClarification: false },
      { id: "eval-02", prompt: "Show orders", expectedTools: ["list_orders"], requiresClarification: false },
      { id: "eval-03", prompt: "Recent orders", expectedTools: ["list_orders"], requiresClarification: false },
    ];
    const okTool = () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ functionCall: { name: "list_orders", args: {} } }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // Default delay (4500ms) applies between prompts 1->2 and 2->3 only
    const defaultOut = await runModelChoiceEval(
      evalPrompts,
      "synthetic-key",
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        fetcher: async () => {
          events.push("fetch");
          return okTool();
        },
        sleep: async (ms: number) => {
          events.push(`sleep:${ms}`);
          sleepCalls.push(ms);
        },
      },
    );

    expect(defaultOut.requestDelayMs).toBe(4500);
    expect(defaultOut.passed).toBe(3);
    expect(events).toEqual(["fetch", "sleep:4500", "fetch", "sleep:4500", "fetch"]);
    expect(sleepCalls).toEqual([4500, 4500]);

    // Custom delay override
    const customSleeps: number[] = [];
    await runModelChoiceEval(
      evalPrompts.slice(0, 2),
      "synthetic-key",
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        requestDelayMs: 1200,
        fetcher: async () => okTool(),
        sleep: async (ms: number) => {
          customSleeps.push(ms);
        },
      },
    );
    expect(customSleeps).toEqual([1200]);

    // Invalid delay fails before calling fetch
    let fetchCalled = false;
    await expect(
      runModelChoiceEval(
        evalPrompts.slice(0, 1),
        "synthetic-key",
        [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
        "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
        {
          requestDelayMs: -50,
          fetcher: async () => {
            fetchCalled = true;
            return okTool();
          },
        },
      ),
    ).rejects.toThrow(/Invalid GEMINI_REQUEST_DELAY_MS/);
    expect(fetchCalled).toBe(false);
  });

  it("retries HTTP 429 and 503 with bounded backoff and Retry-After seconds/HTTP-date support", async () => {
    const fixedNow = Date.parse("2026-12-29T12:00:00.000Z");
    const httpDateHeader = new Date(fixedNow + 4000).toUTCString();
    const pastHttpDateHeader = new Date(fixedNow - 5000).toUTCString();

    expect(GEMINI_MAX_RETRIES).toBe(3);
    expect(parseRetryAfterMs("5", fixedNow)).toBe(5000);
    expect(parseRetryAfterMs("1.2", fixedNow)).toBe(1200);
    expect(parseRetryAfterMs("999", fixedNow)).toBe(GEMINI_MAX_RETRY_DELAY_MS);
    expect(parseRetryAfterMs("-5", fixedNow)).toBeNull();
    expect(parseRetryAfterMs(httpDateHeader, fixedNow)).toBe(4000);
    expect(parseRetryAfterMs(pastHttpDateHeader, fixedNow)).toBe(0);
    expect(parseRetryAfterMs("not-a-valid-header", fixedNow)).toBeNull();

    const okResponse = () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ functionCall: { name: "list_orders", args: {} } }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // 429 with Retry-After seconds -> succeeds on 2nd attempt
    const sleeps429: number[] = [];
    let attempt429 = 0;
    const out429 = await runModelChoiceEval(
      [{ id: "eval-01", prompt: "List orders", expectedTools: ["list_orders"], requiresClarification: false }],
      "synthetic-key",
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        requestDelayMs: 0,
        now: () => fixedNow,
        sleep: async (ms: number) => {
          sleeps429.push(ms);
        },
        fetcher: async () => {
          attempt429 += 1;
          if (attempt429 === 1) {
            return new Response("rate limited", { status: 429, headers: { "retry-after": "7" } });
          }
          return okResponse();
        },
      },
    );
    expect(out429.passed).toBe(1);
    expect(out429.results[0].attempts).toBe(2);
    expect(sleeps429).toEqual([7000]);

    // 503 with HTTP-date then no header (exponential backoff) -> succeeds on 3rd attempt
    const sleeps503: number[] = [];
    let attempt503 = 0;
    const out503 = await runModelChoiceEval(
      [{ id: "eval-02", prompt: "List orders", expectedTools: ["list_orders"], requiresClarification: false }],
      "synthetic-key",
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        requestDelayMs: 0,
        now: () => fixedNow,
        sleep: async (ms: number) => {
          sleeps503.push(ms);
        },
        fetcher: async () => {
          attempt503 += 1;
          if (attempt503 === 1) {
            return new Response("unavailable", { status: 503, headers: { "retry-after": httpDateHeader } });
          }
          if (attempt503 === 2) {
            return new Response("unavailable", { status: 503 });
          }
          return okResponse();
        },
      },
    );
    expect(out503.passed).toBe(1);
    expect(out503.results[0].attempts).toBe(3);
    expect(sleeps503).toEqual([4000, 2000]);
  });

  it("stops after max retries with clear HTTP status and does not retry unrelated errors or malformed JSON", async () => {
    // Retry exhaustion: 4 total attempts (1 initial + 3 retries)
    const exhaustionSleeps: number[] = [];
    let exhaustionAttempts = 0;
    const exhaustedOut = await runModelChoiceEval(
      [{ id: "eval-01", prompt: "List orders", expectedTools: ["list_orders"], requiresClarification: false }],
      "synthetic-key",
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        requestDelayMs: 0,
        sleep: async (ms: number) => {
          exhaustionSleeps.push(ms);
        },
        fetcher: async () => {
          exhaustionAttempts += 1;
          return new Response("rate limited", { status: 429 });
        },
      },
    );
    expect(exhaustionAttempts).toBe(4);
    expect(exhaustionSleeps).toEqual([1000, 2000, 4000]);
    expect(exhaustedOut.passed).toBe(0);
    expect(exhaustedOut.results[0].status).toBe("FAIL");
    expect(exhaustedOut.results[0].attempts).toBe(4);
    expect(exhaustedOut.results[0].reason).toBe("Gemini HTTP 429 (after 3 retries)");

    // Non-retryable HTTP errors (400, 500) and malformed JSON fail on first attempt
    const badSleeps: number[] = [];
    let badCalls = 0;
    const responses = [
      new Response("bad request", { status: 400 }),
      new Response("server error", { status: 500 }),
      new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
    ];
    const nonRetryOut = await runModelChoiceEval(
      [
        { id: "eval-01", prompt: "One", expectedTools: ["list_orders"], requiresClarification: false },
        { id: "eval-02", prompt: "Two", expectedTools: ["list_orders"], requiresClarification: false },
        { id: "eval-03", prompt: "Three", expectedTools: ["list_orders"], requiresClarification: false },
      ],
      "synthetic-key",
      [{ name: "list_orders", description: "List orders", input_schema: { type: "object" } }],
      "https://learn-mcp-step-18-staging.fde-hackathon-second.workers.dev/mcp",
      {
        requestDelayMs: 0,
        sleep: async (ms: number) => {
          badSleeps.push(ms);
        },
        fetcher: async () => responses[badCalls++],
      },
    );
    expect(badCalls).toBe(3);
    expect(badSleeps).toEqual([]);
    expect(nonRetryOut.passed).toBe(0);
    expect(nonRetryOut.results[0].reason).toBe("Gemini HTTP 400");
    expect(nonRetryOut.results[0].attempts).toBe(1);
    expect(nonRetryOut.results[1].reason).toBe("Gemini HTTP 500");
    expect(nonRetryOut.results[1].attempts).toBe(1);
    expect(nonRetryOut.results[2].status).toBe("FAIL");
  });
});
