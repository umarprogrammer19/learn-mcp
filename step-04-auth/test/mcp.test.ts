import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { notifierProxy } from "../src/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signTestAccessToken } from "./auth-helpers";

// These tests run inside the Workers runtime. The official MCP client talks to
// the real Worker (src/index.ts), using only the 2026-07-28 protocol.

const PROTOCOL_VERSION = "2026-07-28";
const ORIGIN = "http://localhost";
let accessToken: Promise<string> | undefined;

function getTestAccessToken(): Promise<string> {
  accessToken ??= signTestAccessToken({
    sub: "step-04-regression-user",
    orgId: "step-04-regression-org",
  });
  return accessToken;
}

// What actually went over the wire, so a test can check the protocol used.
interface SentRequest {
  rpcMethod: string;
  protocolVersion: string | null;
}

interface TestIdentity {
  sub: string;
  orgId: string;
}

interface ConnectOptions {
  sent?: SentRequest[];
  // Awaited before a tools/call request is handed to the Worker.
  beforeToolCall?: () => Promise<void>;
  identity?: TestIdentity;
  authorized?: boolean;
}

async function connect({ sent, beforeToolCall, identity, authorized = true }: ConnectOptions = {}) {
  const client = new Client(
    { name: "step-02-tests", version: "1.0.0" },
    // The client defaults to the older protocol. "pin" means this version or fail.
    { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } },
  );

  const transport = new StreamableHTTPClientTransport(new URL("/mcp", ORIGIN), {
    // Hand each request straight to the Worker under test, with no network.
    fetch: async (url, init) => {
      const request = new Request(url, init);
      if (authorized) {
        const token = identity
          ? await signTestAccessToken(identity)
          : await getTestAccessToken();
        request.headers.set("Authorization", `Bearer ${token}`);
      }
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
  options: Pick<ConnectOptions, "identity" | "authorized"> = {},
): Promise<CallToolResult> {
  const client = await connect(options);
  return client.callTool({ name, arguments: args });
}

function textOf(result: CallToolResult): string {
  const [block, ...rest] = result.content;
  if (block?.type !== "text" || rest.length > 0) {
    throw new Error(`Expected one text block: ${JSON.stringify(result)}`);
  }
  return block.text;
}

async function ensureTestMember(
  userId: string,
  orgId: string,
  role: "admin" | "member",
  name = userId,
): Promise<void> {
  const now = new Date().toISOString();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "organization" (id, name, slug, createdAt) VALUES (?, ?, ?, ?)')
    .bind(orgId, `Org ${orgId}`, `org-${orgId}`, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(userId, name, `${userId}@example.test`, 1, now, now)
    .run();
  await env.DB
    .prepare('INSERT OR IGNORE INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)')
    .bind(`member-${orgId}-${userId}`, orgId, userId, role, now)
    .run();
}

function expectToolError(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return textOf(result);
}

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
    await client.callTool({ name: "list_notes", arguments: {} });

    expect(sent.map((request) => request.rpcMethod)).toEqual(
      expect.arrayContaining(["server/discover", "tools/list", "tools/call"]),
    );
    expect(sent.map((request) => request.rpcMethod)).not.toContain("initialize");
    expect(new Set(sent.map((request) => request.protocolVersion))).toEqual(
      new Set([PROTOCOL_VERSION]),
    );
  });

  it("lists exactly the four notes tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
      "update_note",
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
    { name: "list_notes", title: "List notes" },
    { name: "get_note", title: "Get note" },
    { name: "create_note", title: "Create note" },
    { name: "update_note", title: "Update note" },
    { name: "delete_note", title: "Delete note" },
    { name: "list_company_members", title: "List company members" },
  ])("$name has a title, a description and appropriate annotations", async ({ name, title }) => {
    const tool = await findTool(name);

    expect(tool.title).toBe(title);
    expect(tool.description).toBeTruthy();
    if (name === "list_notes" || name === "get_note") {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      });
    } else if (name === "create_note") {
      expect(tool.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: false,
      });
    } else if (name === "update_note") {
      expect(tool.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      });
    } else if (name === "list_company_members") {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      });
    } else if (name === "delete_note") {
      expect(tool.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: false,
      });
    }
  });

  it("list_notes advertises an optional cursor and limit, and no other arguments", async () => {
    const tool = await findTool("list_notes");

    expect(tool.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        cursor: { type: "string" },
        limit: { type: "integer" },
      },
    });
    expect(tool.inputSchema.required ?? []).toEqual([]);
    expect(tool.outputSchema).toMatchObject({
      required: ["notes", "nextCursor"],
    });
  });

  it("get_note advertises a required id and no other arguments", async () => {
    const tool = await findTool("get_note");

    expect(tool.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", format: "uuid" },
      },
    });
    expect(tool.outputSchema).toMatchObject({
      required: ["id", "title", "body", "type", "tags", "createdAt", "updatedAt"],
    });
  });

  it("create_note advertises required title, optional body/type/tags, and no other arguments", async () => {
    const tool = await findTool("create_note");

    expect(tool.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["title"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 120 },
        body: { type: "string", maxLength: 5000 },
        type: { type: "string", enum: ["task", "reference", "meeting"] },
        tags: { type: "array", items: { type: "string", maxLength: 30 }, maxItems: 5 },
      },
    });
    expect(tool.outputSchema).toMatchObject({
      required: ["id", "title", "body", "type", "tags", "createdAt", "updatedAt"],
    });
  });

  it("delete_note advertises a required id and no other arguments", async () => {
    const tool = await findTool("delete_note");

    expect(tool.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", format: "uuid" },
      },
    });
    expect(tool.outputSchema).toMatchObject({
      required: ["deleted", "id"],
    });
  });
});

describe("list_notes", () => {
  beforeEach(async () => {
    // Clear KV before each test
    const client = await connect();
    // We'll clear by listing and deleting, or just use a fresh namespace via test isolation
    // For simplicity, we'll rely on test isolation in miniflare
  });

  it("returns empty array and null cursor when no notes exist", async () => {
    const result = await callTool("list_notes", {});

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      notes: [],
      nextCursor: null,
    });
    expect(textOf(result)).toBe("No notes found.");
  });

  it("returns notes with preview and metadata", async () => {
    // Create a note first
    const createResult = await callTool("create_note", {
      title: "Test Note",
      body: "This is the body of the test note.",
      type: "reference",
      tags: ["test", "example"],
    });

    expect(createResult.isError).toBeFalsy();
    const created = createResult.structuredContent as {
      id: string;
      title: string;
      body: string;
      type: string;
      tags: string[];
      createdAt: string;
      updatedAt: string;
    };

    // Now list notes
    const result = await callTool("list_notes", {});

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as {
      notes: Array<{
        id: string;
        title: string;
        type: string;
        preview: string;
        createdAt: string;
      }>;
      nextCursor: string | null;
    };
    expect(content.notes).toHaveLength(1);
    expect(content.notes[0].id).toBe(created.id);
    expect(content.notes[0].title).toBe("Test Note");
    expect(content.notes[0].type).toBe("reference");
    expect(content.notes[0].preview).toBe("This is the body of the test note.");
    expect(content.notes[0].createdAt).toBe(created.createdAt);
    expect(content.nextCursor).toBeNull();
    expect(textOf(result)).toContain("Test Note");
    expect(textOf(result)).toContain("reference");
  });

  it("returns paginated results with cursor", async () => {
    // Clear any existing notes from prior tests
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    // Create 5 notes
    const createdIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const result = await callTool("create_note", {
        title: `Pagination Note ${i}`,
        body: `Body of note ${i}`,
      });
      const content = result.structuredContent as { id: string };
      createdIds.push(content.id);
    }

    // First page with limit=2
    const page1 = await callTool("list_notes", { limit: 2 });
    expect(page1.isError).toBeFalsy();
    const content1 = page1.structuredContent as {
      notes: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(content1.notes).toHaveLength(2);
    expect(content1.nextCursor).not.toBeNull();
    const page1Ids = content1.notes.map((n) => n.id);

    // Second page using cursor
    const page2 = await callTool("list_notes", {
      limit: 2,
      cursor: content1.nextCursor!,
    });
    expect(page2.isError).toBeFalsy();
    const content2 = page2.structuredContent as {
      notes: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(content2.notes).toHaveLength(2);
    expect(content2.nextCursor).not.toBeNull();
    const page2Ids = content2.notes.map((n) => n.id);

    // Third page using second cursor
    const page3 = await callTool("list_notes", {
      limit: 2,
      cursor: content2.nextCursor!,
    });
    expect(page3.isError).toBeFalsy();
    const content3 = page3.structuredContent as {
      notes: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(content3.notes).toHaveLength(1);
    expect(content3.nextCursor).toBeNull();
    const page3Ids = content3.notes.map((n) => n.id);

    // Verify no duplicate IDs across pages
    const allReturnedIds = [...page1Ids, ...page2Ids, ...page3Ids];
    const uniqueIds = new Set(allReturnedIds);
    expect(uniqueIds.size).toBe(allReturnedIds.length);

    // Verify all created IDs are returned
    for (const id of createdIds) {
      expect(allReturnedIds).toContain(id);
    }
  });

  it("rejects limit: 0", async () => {
    const message = expectToolError(
      await callTool("list_notes", { limit: 0 }),
    );
    expect(message).toContain("Invalid arguments for tool list_notes");
    expect(message).toContain("limit");
  });

  it("rejects limit: 101", async () => {
    const message = expectToolError(
      await callTool("list_notes", { limit: 101 }),
    );
    expect(message).toContain("Invalid arguments for tool list_notes");
    expect(message).toContain("limit");
  });

  it("accepts limit: 1", async () => {
    const result = await callTool("list_notes", { limit: 1 });
    expect(result.isError).toBeFalsy();
  });

  it("accepts limit: 100", async () => {
    const result = await callTool("list_notes", { limit: 100 });
    expect(result.isError).toBeFalsy();
  });

  it("rejects unknown arguments", async () => {
    const message = expectToolError(
      await callTool("list_notes", { unknown: "argument" }),
    );

    expect(message).toContain("Invalid arguments for tool list_notes");
    expect(message).toContain("unknown");
  });
});

describe("get_note", () => {
  it("retrieves a note by id", async () => {
    // Create a note first
    const createResult = await callTool("create_note", {
      title: "Retrieve Me",
      body: "This note should be retrievable.",
      type: "meeting",
      tags: ["important"],
    });

    const created = createResult.structuredContent as {
      id: string;
      title: string;
      body: string;
      type: string;
      tags: string[];
      createdAt: string;
      updatedAt: string;
    };

    // Now retrieve it
    const result = await callTool("get_note", { id: created.id });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as {
      id: string;
      title: string;
      body: string;
      type: string;
      tags: string[];
      createdAt: string;
      updatedAt: string;
    };
    expect(content.id).toBe(created.id);
    expect(content.title).toBe("Retrieve Me");
    expect(content.body).toBe("This note should be retrievable.");
    expect(content.type).toBe("meeting");
    expect(content.tags).toEqual(["important"]);
    expect(content.createdAt).toBe(created.createdAt);
    expect(content.updatedAt).toBe(created.updatedAt);
    expect(textOf(result)).toContain("Retrieve Me");
    expect(textOf(result)).toContain("This note should be retrievable.");
  });

  it("returns a recoverable tool error for non-existent id", async () => {
    const message = expectToolError(
      await callTool("get_note", { id: "00000000-0000-0000-0000-000000000000" }),
    );

    expect(message).toContain("Note not found");
    expect(message).toContain("00000000-0000-0000-0000-000000000000");
  });

  it("returns a recoverable tool error for invalid uuid format", async () => {
    const message = expectToolError(
      await callTool("get_note", { id: "not-a-uuid" }),
    );

    expect(message).toContain("Invalid arguments for tool get_note");
    expect(message).toContain("id");
  });

  it("rejects unknown arguments", async () => {
    const message = expectToolError(
      await callTool("get_note", { id: "00000000-0000-0000-0000-000000000000", extra: "field" }),
    );

    expect(message).toContain("Invalid arguments for tool get_note");
    expect(message).toContain("extra");
  });
});

describe("create_note", () => {
  it("creates a note with required fields only", async () => {
    const result = await callTool("create_note", {
      title: "Minimal Note",
    });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as {
      id: string;
      title: string;
      body: string;
      type: string;
      tags: string[];
      createdAt: string;
      updatedAt: string;
    };
    expect(content.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(content.title).toBe("Minimal Note");
    expect(content.body).toBe(""); // default
    expect(content.type).toBe("reference"); // default
    expect(content.tags).toEqual([]); // default
    expect(content.createdAt).toBe(content.updatedAt);
    expect(textOf(result)).toContain("Minimal Note");
    expect(textOf(result)).toContain("Created note");
  });

  it("creates a note with all fields", async () => {
    const result = await callTool("create_note", {
      title: "Full Note",
      body: "Complete note with all fields.",
      type: "task",
      tags: ["urgent", "work"],
    });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as {
      id: string;
      title: string;
      body: string;
      type: string;
      tags: string[];
      createdAt: string;
      updatedAt: string;
    };
    expect(content.type).toBe("task");
    expect(content.tags).toEqual(["urgent", "work"]);
    expect(textOf(result)).toContain("Full Note");
  });

  it("rejects missing title", async () => {
    const message = expectToolError(
      await callTool("create_note", { body: "Has body but no title" }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("title");
  });

  it("accepts empty body string", async () => {
    const result = await callTool("create_note", { title: "Has title", body: "" });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { body: string };
    expect(content.body).toBe("");
  });

  it("rejects empty title", async () => {
    const message = expectToolError(
      await callTool("create_note", { title: "", body: "Has body" }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("title");
  });

  it("rejects title longer than 120 characters", async () => {
    const message = expectToolError(
      await callTool("create_note", { title: "a".repeat(121), body: "Body" }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("title");
  });

  it("rejects body longer than 5000 characters", async () => {
    const message = expectToolError(
      await callTool("create_note", { title: "Title", body: "a".repeat(5001) }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("body");
  });

  it("rejects invalid type", async () => {
    const message = expectToolError(
      await callTool("create_note", {
        title: "Title",
        body: "Body",
        type: "invalid",
      }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("type");
  });

  it("rejects too many tags", async () => {
    const message = expectToolError(
      await callTool("create_note", {
        title: "Title",
        body: "Body",
        tags: Array.from({ length: 6 }, (_, i) => `tag${i}`),
      }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("tags");
  });

  it("rejects tag longer than 30 characters", async () => {
    const message = expectToolError(
      await callTool("create_note", {
        title: "Title",
        body: "Body",
        tags: ["a".repeat(31)],
      }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("tags");
  });

  it("rejects metadata over 1024 bytes", async () => {
    // Create a note with max valid title and tags using emoji characters (4 bytes each in UTF-8)
    // 5 tags × 30 emoji chars × 4 bytes = 600 bytes for tags, plus title (120), plus preview (~200)
    // Total exceeds 1024 bytes
    const maxTitle = "a".repeat(120); // max allowed
    const longBody = "b".repeat(5000);
    const emoji = "🎉"; // 4 bytes in UTF-8
    const manyTags = Array.from({ length: 5 }, () => emoji.repeat(30)); // 30 chars = 120 bytes each

    const message = expectToolError(
      await callTool("create_note", {
        title: maxTitle,
        body: longBody,
        tags: manyTags,
      }),
    );

    expect(message).toContain("Note metadata exceeds 1024 bytes");
    expect(message).toContain("1024 bytes");
  });

  it("rejects unknown arguments", async () => {
    const message = expectToolError(
      await callTool("create_note", { title: "Title", body: "Body", unknown: "field" }),
    );

    expect(message).toContain("Invalid arguments for tool create_note");
    expect(message).toContain("unknown");
  });
});

describe("tenant-scoped notes", () => {
  it("keeps notes isolated across users and organizations", async () => {
    await ensureTestMember("tenant-user-a", "tenant-org-a", "member", "Tenant User A");
    await ensureTestMember("tenant-user-b", "tenant-org-a", "member", "Tenant User B");
    await ensureTestMember("tenant-user-a", "tenant-org-b", "member", "Tenant User A");

    const created = await callTool("create_note", { title: "Org A User A" }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-a" },
    });
    expect(created.isError).toBeFalsy();
    const note = created.structuredContent as { id: string };

    const sameOrgOtherUser = await callTool("get_note", { id: note.id }, {
      identity: { sub: "tenant-user-b", orgId: "tenant-org-a" },
    });
    expect(sameOrgOtherUser.isError).toBe(true);

    const crossUserUpdate = await callTool("update_note", { id: note.id, title: "Cross-user update" }, {
      identity: { sub: "tenant-user-b", orgId: "tenant-org-a" },
    });
    expect(crossUserUpdate.isError).toBe(true);

    const crossUserDelete = await callTool("delete_note", { id: note.id }, {
      identity: { sub: "tenant-user-b", orgId: "tenant-org-a" },
    });
    expect(crossUserDelete.isError).toBe(true);

    const sameUserOtherOrg = await callTool("get_note", { id: note.id }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-b" },
    });
    expect(sameUserOtherOrg.isError).toBe(true);

    const crossOrgUpdate = await callTool("update_note", { id: note.id, title: "Cross-org update" }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-b" },
    });
    expect(crossOrgUpdate.isError).toBe(true);

    const crossOrgDelete = await callTool("delete_note", { id: note.id }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-b" },
    });
    expect(crossOrgDelete.isError).toBe(true);

    const ownerUpdate = await callTool("update_note", { id: note.id, title: "Updated by owner" }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-a" },
    });
    expect(ownerUpdate.isError).toBeFalsy();

    const ownerRead = await callTool("get_note", { id: note.id }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-a" },
    });
    expect(ownerRead.isError).toBeFalsy();

    const ownerDelete = await callTool("delete_note", { id: note.id }, {
      identity: { sub: "tenant-user-a", orgId: "tenant-org-a" },
    });
    expect(ownerDelete.isError).toBeFalsy();
  });

  it("paginates only within the caller's user and organization scope", async () => {
    await ensureTestMember("page-user-a", "page-org-a", "member", "Page User A");
    await ensureTestMember("page-user-b", "page-org-a", "member", "Page User B");

    for (const title of ["A1", "A2", "A3"]) {
      const created = await callTool("create_note", { title }, {
        identity: { sub: "page-user-a", orgId: "page-org-a" },
      });
      expect(created.isError).toBeFalsy();
    }
    await callTool("create_note", { title: "B1" }, {
      identity: { sub: "page-user-b", orgId: "page-org-a" },
    });

    const first = await callTool("list_notes", { limit: 1 }, {
      identity: { sub: "page-user-a", orgId: "page-org-a" },
    });
    expect(first.isError).toBeFalsy();
    const firstContent = first.structuredContent as { notes: Array<{ title: string }>; nextCursor: string | null };
    expect(firstContent.notes).toHaveLength(1);
    expect(firstContent.notes.every((note) => ["A1", "A2", "A3"].includes(note.title))).toBe(true);

    if (firstContent.nextCursor) {
      const second = await callTool("list_notes", { limit: 100, cursor: firstContent.nextCursor }, {
        identity: { sub: "page-user-a", orgId: "page-org-a" },
      });
      const secondContent = second.structuredContent as { notes: Array<{ title: string }> };
      expect(secondContent.notes.every((note) => ["A1", "A2", "A3"].includes(note.title))).toBe(true);
    }
  });

  it("fails closed for missing or unrecognized tenant context", async () => {
    const missing = await exports.default.fetch(new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
    }));
    expect(missing.status).toBe(401);

    const unknown = await callTool("list_notes", {}, {
      identity: { sub: "unknown-user", orgId: "unknown-org" },
    });
    expectToolError(unknown);
  });
});

describe("list_company_members", () => {
  it("allows an organization admin to list members", async () => {
    await ensureTestMember("admin-user", "admin-org", "admin", "Admin User");
    await ensureTestMember("member-user", "admin-org", "member", "Member User");

    const result = await callTool("list_company_members", {}, {
      identity: { sub: "admin-user", orgId: "admin-org" },
    });
    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as {
      organizationId: string;
      members: Array<{ userId: string; role: string }>;
    };
    expect(content.organizationId).toBe("admin-org");
    expect(content.members.map((member) => member.userId)).toEqual(expect.arrayContaining(["admin-user", "member-user"]));
  });

  it("denies a regular member", async () => {
    await ensureTestMember("member-only", "member-org", "member", "Member Only");
    const result = await callTool("list_company_members", {}, {
      identity: { sub: "member-only", orgId: "member-org" },
    });
    expect(textOf(result)).toContain("Forbidden");
    expect(result.isError).toBe(true);
  });

  it("does not allow one organization admin to list another organization", async () => {
    await ensureTestMember("admin-a", "cross-org-a", "admin", "Admin A");
    await ensureTestMember("admin-b", "cross-org-b", "admin", "Admin B");

    const result = await callTool("list_company_members", {}, {
      identity: { sub: "admin-a", orgId: "cross-org-b" },
    });
    expect(result.isError).toBe(true);
  });

  it("rejects unauthenticated and malformed tenant claims", async () => {
    const unauthenticated = await exports.default.fetch(new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
    }));
    expect(unauthenticated.status).toBe(401);

    const unknown = await callTool("list_company_members", {}, {
      identity: { sub: "malformed-user", orgId: "malformed-org" },
    });
    expect(unknown.isError).toBe(true);
  });
});

describe("delete_note", () => {
  it("deletes an existing note", async () => {
    // Create a note first
    const createResult = await callTool("create_note", {
      title: "To Delete",
      body: "This note will be deleted.",
    });

    const created = createResult.structuredContent as { id: string };

    // Delete it
    const result = await callTool("delete_note", { id: created.id });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { deleted: true; id: string };
    expect(content.deleted).toBe(true);
    expect(content.id).toBe(created.id);
    expect(textOf(result)).toContain("Deleted note");
    expect(textOf(result)).toContain(created.id);

    // Verify it's gone
    const getResult = await callTool("get_note", { id: created.id });
    expect(getResult.isError).toBe(true);
  });

  it("returns error for non-existent note", async () => {
    const message = expectToolError(
      await callTool("delete_note", {
        id: "00000000-0000-0000-0000-000000000000",
      }),
    );

    expect(message).toContain("Note not found");
    expect(message).toContain("00000000-0000-0000-0000-000000000000");
  });

  it("rejects invalid uuid format", async () => {
    const message = expectToolError(
      await callTool("delete_note", { id: "not-a-uuid" }),
    );

    expect(message).toContain("Invalid arguments for tool delete_note");
    expect(message).toContain("id");
  });

  it("rejects unknown arguments", async () => {
    const message = expectToolError(
      await callTool("delete_note", { id: "00000000-0000-0000-0000-000000000000", extra: "field" }),
    );

    expect(message).toContain("Invalid arguments for tool delete_note");
    expect(message).toContain("extra");
  });
});

describe("unknown arguments", () => {
  it.each([
    {
      label: "an extra list_notes argument",
      tool: "list_notes",
      args: { cursor: "abc", extra: "field" },
      unknownKey: "extra",
    },
    {
      label: "an extra get_note argument",
      tool: "get_note",
      args: { id: "00000000-0000-0000-0000-000000000000", extra: "field" },
      unknownKey: "extra",
    },
    {
      label: "an extra create_note argument",
      tool: "create_note",
      args: { title: "Title", body: "Body", extra: "field" },
      unknownKey: "extra",
    },
    {
      label: "an extra update_note argument",
      tool: "update_note",
      args: { id: "00000000-0000-0000-0000-000000000000", title: "Updated", extra: "field" },
      unknownKey: "extra",
    },
    {
      label: "an extra delete_note argument",
      tool: "delete_note",
      args: { id: "00000000-0000-0000-0000-000000000000", extra: "field" },
      unknownKey: "extra",
    },
    {
      label: "an extra list_company_members argument",
      tool: "list_company_members",
      args: { organizationId: "injected", extra: "field" },
      unknownKey: "organizationId",
    },
  ])("rejects $label", async ({ tool, args, unknownKey }) => {
    const message = expectToolError(await callTool(tool, args));

    expect(message).toContain(`Invalid arguments for tool ${tool}`);
    expect(message).toContain(unknownKey);
  });
});

describe("resources", () => {
  it("resources/list returns empty array when no notes exist", async () => {
    // Clean up any leftover notes from prior test runs
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources).toEqual([]);
  });

  it("resources/templates/list returns the note template", async () => {
    const client = await connect();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates).toHaveLength(1);
    expect(resourceTemplates[0].uriTemplate).toBe("note://{id}");
    expect(resourceTemplates[0].name).toBe("note");
    expect(resourceTemplates[0].mimeType).toBe("text/plain");
  });

  it("resources/list returns concrete note resources after create", async () => {
    // Clean up any leftover notes from prior test runs
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    const createResult = await callTool("create_note", {
      title: "Resource Note",
      body: "Body of resource note.",
      type: "reference",
      tags: ["test"],
    });
    const created = createResult.structuredContent as { id: string; title: string };

    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(1);
    expect(resources[0].uri).toBe(`note://${created.id}`);
    expect(resources[0].name).toBe("Resource Note");
    expect(resources[0].mimeType).toBe("text/plain");
  });

  it("resources/read returns note text for a valid URI", async () => {
    // Clean up any leftover notes from prior test runs
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    const createResult = await callTool("create_note", {
      title: "Read Me",
      body: "Full body content here.",
      type: "task",
      tags: ["important"],
    });
    const created = createResult.structuredContent as { id: string };

    const client = await connect();
    const result = await client.readResource({ uri: `note://${created.id}` });
    expect(result.contents).toHaveLength(1);
    const content = result.contents[0] as { uri: string; mimeType?: string; text: string };
    expect(content.uri).toBe(`note://${created.id}`);
    expect(content.mimeType).toBe("text/plain");
    expect(content.text).toContain("Read Me");
    expect(content.text).toContain("Full body content here.");
  });

  it("resources/read returns error text for malformed URI (no id)", async () => {
    const client = await connect();
    await expect(
      client.readResource({ uri: "note://" }),
    ).rejects.toThrow();
  });

  it("resources/read returns error text for invalid UUID", async () => {
    const client = await connect();
    const result = await client.readResource({ uri: "note://not-a-uuid" });
    expect(result.contents).toHaveLength(1);
    expect((result.contents[0] as { text: string }).text).toContain("Invalid note ID");
  });

  it("resources/read returns not-found for valid UUID of nonexistent note", async () => {
    const client = await connect();
    const result = await client.readResource({
      uri: "note://00000000-0000-0000-0000-000000000000",
    });
    expect(result.contents).toHaveLength(1);
    expect((result.contents[0] as { text: string }).text).toContain("Note not found");
  });

  it("resources/list reflects deletion after delete_note", async () => {
    // Clean up any leftover notes from prior test runs
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    const createResult = await callTool("create_note", {
      title: "To Delete",
      body: "Will be deleted.",
    });
    const created = createResult.structuredContent as { id: string };
    await callTool("delete_note", { id: created.id });

    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources.find((r) => r.uri === `note://${created.id}`)).toBeUndefined();
  });
});

describe("prompts", () => {
  it("prompts/list returns the summarize_notes prompt", async () => {
    const client = await connect();
    const { prompts } = await client.listPrompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].name).toBe("summarize_notes");
  });

  it("prompts/get without tag returns a message referencing all notes", async () => {
    // Clean up
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    await callTool("create_note", { title: "Note A", body: "Body A.", tags: ["work"] });
    await callTool("create_note", { title: "Note B", body: "Body B.", tags: ["personal"] });

    const client = await connect();
    const result = await client.getPrompt({ name: "summarize_notes" });
    expect(result.messages).toHaveLength(1);
    const msg = result.messages[0];
    expect(msg.role).toBe("user");
    const text = (msg.content as { text: string }).text;
    expect(text).toContain("Note A");
    expect(text).toContain("Note B");
    expect(text).toContain("Body A.");
    expect(text).toContain("Body B.");
  });

  it("prompts/get with tag filters notes", async () => {
    // Clean up
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    await callTool("create_note", { title: "Work Note", body: "Work body.", tags: ["work"] });
    await callTool("create_note", { title: "Personal Note", body: "Personal body.", tags: ["personal"] });

    const client = await connect();
    const result = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "work" } });
    const text = (result.messages[0].content as { text: string }).text;
    expect(text).toContain("Work Note");
    expect(text).not.toContain("Personal Note");
  });

  it("prompts/get with no notes returns empty message", async () => {
    // Clean up
    let cursor: string | null = null;
    do {
      const listResult = await callTool("list_notes", { limit: 100, cursor: cursor ?? undefined });
      const content = listResult.structuredContent as { notes: Array<{ id: string }>; nextCursor: string | null };
      for (const note of content.notes) {
        await callTool("delete_note", { id: note.id });
      }
      cursor = content.nextCursor;
    } while (cursor);

    const client = await connect();
    const result = await client.getPrompt({ name: "summarize_notes" });
    const text = (result.messages[0].content as { text: string }).text;
    expect(text).toContain("No notes found");
  });
});

describe("notifications", () => {
  it("create_note succeeds and explicitly invokes handler.notify.resourcesChanged()", async () => {
    const spy = vi.spyOn(notifierProxy as any, "resourcesChanged").mockImplementation(() => {});
    const result = await callTool("create_note", {
      title: "Notified Note",
      body: "Testing notification path.",
    });
    expect(result.isError).toBeFalsy();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("delete_note succeeds and explicitly invokes handler.notify.resourcesChanged()", async () => {
    const spy = vi.spyOn(notifierProxy as any, "resourcesChanged").mockImplementation(() => {});
    const createResult = await callTool("create_note", {
      title: "To Delete",
      body: "Will be deleted.",
    });
    const created = createResult.structuredContent as { id: string };

    spy.mockClear();

    const result = await callTool("delete_note", { id: created.id });
    expect(result.isError).toBeFalsy();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("metadata-size failure on create_note does not publish notification", async () => {
    const spy = vi.spyOn(notifierProxy as any, "resourcesChanged").mockImplementation(() => {});
    const maxTitle = "a".repeat(120);
    const longBody = "b".repeat(5000);
    const emoji = "🎉";
    const manyTags = Array.from({ length: 5 }, () => emoji.repeat(30));

    const result = await callTool("create_note", {
      title: maxTitle,
      body: longBody,
      tags: manyTags,
    });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("non-existent note failure on delete_note does not publish notification", async () => {
    const spy = vi.spyOn(notifierProxy as any, "resourcesChanged").mockImplementation(() => {});
    const result = await callTool("delete_note", {
      id: "00000000-0000-0000-0000-000000000000",
    });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("notification publishing without active listeners does not break successful tool execution", async () => {
    const spy = vi.spyOn(notifierProxy as any, "resourcesChanged").mockImplementation(() => {});
    const result = await callTool("create_note", {
      title: "No Listeners Note",
    });
    expect(result.isError).toBeFalsy();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(() => notifierProxy.resourcesChanged()).not.toThrow();
    spy.mockRestore();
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
  it("gives each of 20 simultaneous create_note calls only its own data", async () => {
    const titles = Array.from(
      { length: 20 },
      (_, index) => `Concurrent Note ${String(index + 1).padStart(2, "0")}`,
    );
    // No call reaches the Worker until all 20 are ready, so they must overlap.
    const beforeToolCall = createGate(titles.length);
    // Twenty separate clients, like twenty separate users.
    const calls = await Promise.all(
      titles.map(async (title) => ({
        title,
        client: await connect({ beforeToolCall }),
      })),
    );

    const answers = await Promise.all(
      calls.map(async ({ title, client }) => ({
        title,
        result: await client.callTool({
          name: "create_note",
          arguments: { title, body: `Body for ${title}` },
        }),
      })),
    );

    expect(answers).toHaveLength(20);
    for (const { title, result } of answers) {
      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as { title: string; id: string };
      expect(content.title).toBe(title);

      const wholeResponse = JSON.stringify(result);
      const leaked = titles.filter(
        (other) => other !== title && wholeResponse.includes(other),
      );
      expect(leaked).toEqual([]);
    }
  });
});