import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests run inside the Workers runtime. The official MCP client talks to
// the real Worker (src/index.ts), using only the 2026-07-28 protocol.

const PROTOCOL_VERSION = "2026-07-28";
const ORIGIN = "http://localhost";

// What actually went over the wire, so a test can check the protocol used.
interface SentRequest {
  rpcMethod: string;
  protocolVersion: string | null;
}

interface ConnectOptions {
  sent?: SentRequest[];
  // Awaited before a tools/call request is handed to the Worker.
  beforeToolCall?: () => Promise<void>;
}

async function connect({ sent, beforeToolCall }: ConnectOptions = {}) {
  const client = new Client(
    { name: "step-01-tests", version: "1.0.0" },
    // The client defaults to the older protocol. "pin" means this version or fail.
    { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } },
  );

  const transport = new StreamableHTTPClientTransport(new URL("/mcp", ORIGIN), {
    // Hand each request straight to the Worker under test, with no network.
    fetch: async (url, init) => {
      const request = new Request(url, init);
      // A real HTTP client always sends Host; a Request built here doesn't. The
      // handler requires it on localhost (DNS rebinding protection).
      request.headers.set("Host", new URL(request.url).host);
      const { method } = await request.clone().json<{ method: string }>();
      sent?.push({
        rpcMethod: method,
        protocolVersion: request.headers.get("MCP-Protocol-Version"),
      });
      if (method === "tools/call") {
        await beforeToolCall?.();
      }
      return exports.default.fetch(request);
    },
  });

  await client.connect(transport);
  return client;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const client = await connect();
  return client.callTool({ name, arguments: args });
}

function textOf(result: CallToolResult): string {
  const [block, ...rest] = result.content;
  if (block?.type !== "text" || rest.length > 0) {
    throw new Error(`Expected one text block: ${JSON.stringify(result)}`);
  }
  return block.text;
}

function expectToolError(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return textOf(result);
}

const greetingFor = (name: string) => `Hello, ${name}! Have a wonderful day.`;

describe("protocol and discovery", () => {
  it("offers only the 2026-07-28 protocol", async () => {
    const client = await connect();

    expect(client.getNegotiatedProtocolVersion()).toBe(PROTOCOL_VERSION);
    expect(client.getDiscoverResult()?.supportedVersions).toEqual([
      PROTOCOL_VERSION,
    ]);
  });

  it("sends every request as 2026-07-28, with no initialize handshake", async () => {
    const sent: SentRequest[] = [];
    const client = await connect({ sent });
    await client.listTools();
    await client.callTool({ name: "greet", arguments: { name: "Ayesha" } });

    expect(sent.map((request) => request.rpcMethod)).toEqual(
      expect.arrayContaining(["server/discover", "tools/list", "tools/call"]),
    );
    expect(sent.map((request) => request.rpcMethod)).not.toContain("initialize");
    expect(new Set(sent.map((request) => request.protocolVersion))).toEqual(
      new Set([PROTOCOL_VERSION]),
    );
  });

  it("lists exactly the greet and get_time tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "get_time",
      "greet",
    ]);
  });
});

describe("tool definitions", () => {
  async function findTool(name: string) {
    const client = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) {
      throw new Error(`Tool ${name} is not listed`);
    }
    return tool;
  }

  it.each([
    { name: "greet", title: "Greet someone" },
    { name: "get_time", title: "Get current time" },
  ])("$name has a title, a description and read-only annotations", async ({ name, title }) => {
    const tool = await findTool(name);

    expect(tool.title).toBe(title);
    expect(tool.description).toBeTruthy();
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it("greet advertises a required, length-limited name and no other arguments", async () => {
    const tool = await findTool("greet");

    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: { name: { type: "string", minLength: 1, maxLength: 100 } },
    });
    expect(tool.outputSchema).toMatchObject({ required: ["greeting"] });
  });

  it("get_time advertises an optional timezone that defaults to UTC, and no other arguments", async () => {
    const tool = await findTool("get_time");

    expect(tool.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        timezone: { type: "string", default: "UTC", maxLength: 64 },
      },
    });
    expect(tool.inputSchema.required ?? []).toEqual([]);
    expect(tool.outputSchema).toMatchObject({
      required: ["timezone", "utcTime", "localTime"],
    });
  });
});

describe("greet", () => {
  it.each([
    { label: "a plain name", input: "Ayesha", used: "Ayesha" },
    { label: "a name with spaces around it", input: "  Ayesha  ", used: "Ayesha" },
    { label: "a name of exactly 100 characters", input: "a".repeat(100), used: "a".repeat(100) },
  ])("greets $label", async ({ input, used }) => {
    const result = await callTool("greet", { name: input });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(greetingFor(used));
    expect(result.structuredContent).toEqual({ greeting: greetingFor(used) });
  });

  it.each([
    { label: "a missing name", args: {} },
    { label: "an empty name", args: { name: "" } },
    { label: "a name of only spaces", args: { name: "   " } },
    { label: "a name of 101 characters", args: { name: "a".repeat(101) } },
    { label: "a name that is not a string", args: { name: 42 } },
  ])("rejects $label with a tool error", async ({ args }) => {
    const message = expectToolError(await callTool("greet", args));

    expect(message).toContain("Invalid arguments for tool greet");
    expect(message).toContain("name");
  });
});

describe("get_time", () => {
  // Freeze the clock so expected times can be exact. Only Date is faked, so the
  // client's timers keep working.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T17:10:45.123Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function expectTime(
    args: Record<string, unknown>,
    expected: { timezone: string; utcTime: string; localTime: string },
  ) {
    const result = await callTool("get_time", args);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(expected);
    expect(textOf(result)).toBe(
      `Current time in ${expected.timezone}: ${expected.localTime} (UTC: ${expected.utcTime})`,
    );
  }

  it("defaults to UTC", async () => {
    await expectTime(
      {},
      {
        timezone: "UTC",
        utcTime: "2026-12-01T17:10:45.123Z",
        localTime: "2026-12-01T17:10:45+00:00",
      },
    );
  });

  it("returns Asia/Karachi time with a +05:00 offset", async () => {
    await expectTime(
      { timezone: "Asia/Karachi" },
      {
        timezone: "Asia/Karachi",
        utcTime: "2026-12-01T17:10:45.123Z",
        localTime: "2026-12-01T22:10:45+05:00",
      },
    );
  });

  it("moves to the next day and writes midnight as hour 00", async () => {
    vi.setSystemTime(new Date("2026-12-31T19:00:00.000Z"));

    await expectTime(
      { timezone: "Asia/Karachi" },
      {
        timezone: "Asia/Karachi",
        utcTime: "2026-12-31T19:00:00.000Z",
        localTime: "2027-01-01T00:00:00+05:00",
      },
    );
  });

  it("keeps the caller's zone name (Asia/Kolkata is not renamed)", async () => {
    await expectTime(
      { timezone: "Asia/Kolkata" },
      {
        timezone: "Asia/Kolkata",
        utcTime: "2026-12-01T17:10:45.123Z",
        localTime: "2026-12-01T22:40:45+05:30",
      },
    );
  });

  it.each(["Mars/Olympus", "PKT", "+05:00"])(
    "returns a recoverable tool error for the invalid time zone %s",
    async (timezone) => {
      const message = expectToolError(await callTool("get_time", { timezone }));

      expect(message).toContain(`Unknown time zone "${timezone}"`);
      expect(message).toContain("Asia/Karachi");
      expect(message).toContain("leave timezone out");
    },
  );
});

describe("unknown arguments", () => {
  it.each([
    {
      label: "timeZone instead of timezone",
      tool: "get_time",
      args: { timeZone: "Asia/Karachi" },
      unknownKey: "timeZone",
    },
    {
      label: "an extra get_time argument",
      tool: "get_time",
      args: { timezone: "UTC", format: "12h" },
      unknownKey: "format",
    },
    {
      label: "an extra greet argument",
      tool: "greet",
      args: { name: "Ayesha", nickname: "Ash" },
      unknownKey: "nickname",
    },
  ])("rejects $label", async ({ tool, args, unknownKey }) => {
    const message = expectToolError(await callTool(tool, args));

    expect(message).toContain(`Invalid arguments for tool ${tool}`);
    // Naming the bad key lets the model correct its next call.
    expect(message).toContain(unknownKey);
  });
});

describe("routing", () => {
  it.each(["/", "/nope", "/mcp/", "/mcp/extra"])(
    "returns 404 for the unsupported route %s",
    async (path) => {
      const response = await exports.default.fetch(new URL(path, ORIGIN).href);

      expect(response.status).toBe(404);
    },
  );
});

// Returns a function that makes each caller wait until `size` callers are
// waiting, then releases them all at once.
function createGate(size: number): () => Promise<void> {
  let waiting = 0;
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    waiting += 1;
    if (waiting === size) {
      open();
    }
    return opened;
  };
}

describe("concurrency", () => {
  it("gives each of 20 simultaneous greet calls only its own name", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `Caller-${String(index + 1).padStart(2, "0")}`,
    );
    // No call reaches the Worker until all 20 are ready, so they must overlap.
    // If fewer than 20 arrived, the gate would stay shut and the test time out.
    const beforeToolCall = createGate(names.length);
    // Twenty separate clients, like twenty separate users.
    const calls = await Promise.all(
      names.map(async (name) => ({
        name,
        client: await connect({ beforeToolCall }),
      })),
    );

    const answers = await Promise.all(
      calls.map(async ({ name, client }) => ({
        name,
        result: await client.callTool({ name: "greet", arguments: { name } }),
      })),
    );

    expect(answers).toHaveLength(20);
    for (const { name, result } of answers) {
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toBe(greetingFor(name));
      expect(result.structuredContent).toEqual({ greeting: greetingFor(name) });

      const wholeResponse = JSON.stringify(result);
      const leaked = names.filter(
        (other) => other !== name && wholeResponse.includes(other),
      );
      expect(leaked).toEqual([]);
    }
  });
});
