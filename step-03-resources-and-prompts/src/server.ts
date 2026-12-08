import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { env } from "cloudflare:workers";

// The factory. The handler calls it for every request, so each request gets its
// own server. Tools access bindings via `env` from cloudflare:workers.
// Never move the McpServer outside this function.
export function createServer(getNotifier: () => ServerNotifier | undefined): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-03", version: "0.1.0" },
    {
      capabilities: {
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );

  // ============================================================
  // Schemas
  // ============================================================

  const NoteTypeSchema = z.enum(["task", "reference", "meeting"]);

  const TagSchema = z.string().trim().min(1).max(30);

  const NoteSchema = z.object({
    id: z.string().uuid(),
    title: z.string(),
    body: z.string(),
    type: NoteTypeSchema,
    tags: z.array(z.string()),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  });

  const NoteSummarySchema = z.object({
    id: z.string().uuid(),
    title: z.string(),
    type: NoteTypeSchema,
    tags: z.array(z.string()),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    preview: z.string().max(200),
  });

  const ListNotesOutputSchema = z.object({
    notes: z.array(NoteSummarySchema),
    nextCursor: z.string().nullable(),
  });

  const GetNoteInputSchema = z.strictObject({
    id: z.string().uuid(),
  });

  const CreateNoteInputSchema = z.strictObject({
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().max(5000).optional().default(""),
    type: NoteTypeSchema.default("reference"),
    tags: z.array(TagSchema).max(5).optional().default([]),
  });

  const DeleteNoteInputSchema = z.strictObject({
    id: z.string().uuid(),
  });

  const DeleteNoteOutputSchema = z.object({
    deleted: z.literal(true),
    id: z.string().uuid(),
  });

  // ============================================================
  // Helpers
  // ============================================================

  const KEY_PREFIX = "demo:note:";

  function makeKey(id: string): string {
    return `${KEY_PREFIX}${id}`;
  }

  function generatePreview(body: string): string {
    const trimmed = body.trim();
    if (trimmed.length <= 200) return trimmed;
    return trimmed.slice(0, 197) + "...";
  }

  function buildMetadata(note: z.infer<typeof NoteSchema>) {
    return {
      id: note.id,
      title: note.title,
      type: note.type,
      tags: note.tags,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      preview: generatePreview(note.body),
    };
  }

  async function checkMetadataSize(metadata: object): Promise<void> {
    const json = JSON.stringify(metadata);
    const bytes = new TextEncoder().encode(json).length;
    if (bytes > 1024) {
      throw new Error(
        `Note metadata exceeds 1024 bytes (${bytes} bytes). Reduce title, tags, or preview length.`,
      );
    }
  }

  function formatNoteSummary(summary: z.infer<typeof NoteSummarySchema>): string {
    const tags = summary.tags.length > 0 ? ` [${summary.tags.join(", ")}]` : "";
    return `- ${summary.title} (${summary.type})${tags}\n  ${summary.preview}`;
  }

  function formatNote(note: z.infer<typeof NoteSchema>): string {
    const tags = note.tags.length > 0 ? ` [${note.tags.join(", ")}]` : "";
    return `${note.title} (${note.type})${tags}\n${note.body}\nCreated: ${note.createdAt} | Updated: ${note.updatedAt}`;
  }

  // ============================================================
  // list_notes
  // ============================================================

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List notes with cursor-based pagination. Returns note summaries (title, type, tags, timestamps, preview) without full bodies. Use the cursor from the previous response to fetch the next page.",
      inputSchema: z.strictObject({
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      outputSchema: ListNotesOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
    },
    async ({ cursor, limit }) => {
      const { NOTES } = env;
      const namespace = NOTES;

      const result = await namespace.list({
        prefix: KEY_PREFIX,
        cursor,
        limit,
      });

      const notes: z.infer<typeof NoteSummarySchema>[] = [];

      for (const key of result.keys) {
        const metadata = key.metadata as
          | z.infer<typeof NoteSummarySchema>
          | undefined;
        if (metadata) {
          notes.push(metadata);
        }
      }

      const nextCursor = result.list_complete ? null : result.cursor;

      const textLines = notes.map(formatNoteSummary);
      const text =
        textLines.length > 0
          ? `Found ${notes.length} note(s):\n${textLines.join("\n")}`
          : "No notes found.";

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, nextCursor },
      };
    },
  );

  // ============================================================
  // get_note
  // ============================================================

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Retrieve a single note by its UUID, including the full body content.",
      inputSchema: GetNoteInputSchema,
      outputSchema: NoteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const { NOTES } = env;
      const namespace = NOTES;
      const key = makeKey(id);

      const note = await namespace.get<z.infer<typeof NoteSchema>>(key, {
        type: "json",
      });

      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note not found: ${id}. Use list_notes to see available notes.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: formatNote(note) }],
        structuredContent: note,
      };
    },
  );

  // ============================================================
  // create_note
  // ============================================================

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a new note with title, optional body, type (task, reference, meeting), and up to 5 tags. Returns the created note with its generated UUID.",
      inputSchema: CreateNoteInputSchema,
      outputSchema: NoteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: false,
      },
    },
    async ({ title, body, type, tags }) => {
      const { NOTES } = env;
      const namespace = NOTES;
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const key = makeKey(id);

      const note: z.infer<typeof NoteSchema> = {
        id,
        title,
        body,
        type,
        tags,
        createdAt: now,
        updatedAt: now,
      };

      const metadata = buildMetadata(note);
      try {
        await checkMetadataSize(metadata);
      } catch (e) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: e instanceof Error ? e.message : "Metadata size check failed",
            },
          ],
        };
      }

      await namespace.put(key, JSON.stringify(note), { metadata });

      // Notify subscribers that the resource list changed. The notifier is captured
      // per isolate; if it isn't available yet, the call is a no-op.
      getNotifier()?.resourcesChanged();

      return {
        content: [{ type: "text", text: `Created note "${title}" (${id})` }],
        structuredContent: note,
      };
    },
  );

  // ============================================================
  // delete_note
  // ============================================================

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Delete a note by its UUID. Returns an error if the note does not exist.",
      inputSchema: DeleteNoteInputSchema,
      outputSchema: DeleteNoteOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: false,
      },
    },
    async ({ id }) => {
      const { NOTES } = env;
      const namespace = NOTES;
      const key = makeKey(id);

      // Check if note exists first
      const existing = await namespace.get(key);
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note not found: ${id}. Use list_notes to see available notes.`,
            },
          ],
        };
      }

      await namespace.delete(key);

      // Notify subscribers that the resource list changed.
      getNotifier()?.resourcesChanged();

      return {
        content: [{ type: "text", text: `Deleted note ${id}` }],
        structuredContent: { deleted: true as const, id },
      };
    },
  );

  // ============================================================
  // Resource: note://{id}
  // ============================================================

  const noteResourceTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const { NOTES } = env;
      const result = await NOTES.list({ prefix: KEY_PREFIX, limit: 100 });

      const resources = result.keys
        .filter((k) => k.metadata)
        .map((k) => {
          const meta = k.metadata as z.infer<typeof NoteSummarySchema>;
          return {
            uri: `note://${meta.id}`,
            name: meta.title,
            mimeType: "text/plain",
          };
        });

      return { resources };
    },
  });

  server.registerResource(
    "note",
    noteResourceTemplate,
    {
      title: "Note",
      description: "A single note stored in Workers KV, addressed by its UUID.",
      mimeType: "text/plain",
    },
    async (uri, params) => {
      const id = typeof params.id === "string" ? params.id : "";

      // Strict UUID validation
      const parsed = z.string().uuid().safeParse(id);
      if (!parsed.success) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: `Invalid note ID: ${id}. A valid UUID is required.`,
            },
          ],
        };
      }

      const { NOTES } = env;
      const key = makeKey(id);
      const note = await NOTES.get<z.infer<typeof NoteSchema>>(key, {
        type: "json",
      });

      if (!note) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: `Note not found: ${id}.`,
            },
          ],
        };
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNote(note),
          },
        ],
      };
    },
  );

  // ============================================================
  // Prompt: summarize_notes
  // ============================================================

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Generate a prompt that asks the model to summarize all notes, optionally filtered by a tag.",
      argsSchema: {
        tag: z.string().trim().min(1).max(30).optional(),
      },
    },
    async ({ tag }) => {
      const { NOTES } = env;
      const result = await NOTES.list({ prefix: KEY_PREFIX, limit: 100 });

      const notes: z.infer<typeof NoteSchema>[] = [];
      for (const key of result.keys) {
        if (!key.metadata) continue;
        const note = await NOTES.get<z.infer<typeof NoteSchema>>(key.name, {
          type: "json",
        });
        if (note) {
          if (tag && !note.tags.includes(tag)) continue;
          notes.push(note);
        }
      }

      const lines = notes.map(
        (n) =>
          `### ${n.title} (${n.type})\nTags: ${n.tags.join(", ") || "none"}\n${n.body}`,
      );

      const tagClause = tag ? ` tagged "${tag}"` : "";
      const text =
        notes.length > 0
          ? `Summarize the following notes${tagClause}. Group them by type and highlight key themes:\\n\\n${lines.join("\\n\\n")}`
          : `No notes found${tagClause}.`;

      return {
        messages: [
          {
            role: "user",
            content: { type: "text", text },
          },
        ],
      };
    },
  );

  return server;
}