# Bad vs. Good Tool Design

## The Bad Tool: `manage_notes`

```typescript
// src/bad-tool.ts (excerpt)
server.registerTool(
  "manage_notes",
  {
    inputSchema: z.object({
      action: z.string(),
      data: z.any().optional(),
    }),
  },
  async ({ action, data }) => { /* ... */ }
);
```

## The Good Tools: `list_notes`, `get_note`, `create_note`, `delete_note`

```typescript
// src/server.ts (excerpt)
server.registerTool(
  "list_notes",
  {
    description: "List notes for the current user, paginated by cursor.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: ListNotesInputSchema,
    outputSchema: ListNotesOutputSchema,
  },
  async ({ cursor, limit }) => { /* ... */ }
);
```

## Comparison

| Design Principle | Bad Tool (`manage_notes`) | Good Tools (actual implementation) | Why It Matters |
|---|---|---|---|
| Name specificity | Vague ("manage_notes") | Specific ("list_notes", "get_note", "create_note", "delete_note") | Clients like claude.ai may search tool names and descriptions using words from the user's request. Specific names increase the chance of selection, but vague names are not guaranteed to be ignored — selection depends on the client's search mechanism and the model's reasoning. |
| Description | None | Each has a one-line description stating what it does and what it does not do | Names, descriptions, and schemas all contribute to tool selection. Descriptions are the primary contract the model reads when deciding whether to call a tool, but they are not the only signal — the tool name and input schema also inform the decision. |
| Schema tightness | `action: z.string()`, `data: z.any()` | Enums (`z.enum(["task","reference","meeting"])`), limits (`z.number().int().min(1).max(100)`), UUID format (`z.string().uuid()`), `.trim()`, `.min(1).max(120)` | Every constraint expressed in the schema is one fewer invalid call reaching runtime. The production schemas use tight constraints but do not currently use `.describe()` on every parameter — adding `.describe()` would be an additional improvement per the build-mcp-server skill guidance. |
| Granularity | One god-tool with `action` parameter | One tool per action | Separate tools can have separate input schemas and annotations. A single tool cannot mark "list" as read-only and "delete" as destructive simultaneously. |
| Annotations | None (compatible hosts receive no read-only or destructive hints) | `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` set per tool | Annotations are hints to compatible hosts. Hosts that support them may use them for auto-approval or confirmation dialogs, but behavior varies by client. |
| Structured output | Text only (`content` array) | `outputSchema` + `structuredContent` on every tool | Structured content lets clients and UIs read results reliably without parsing text. Text fallback is still included for hosts that do not read `structuredContent`. |
| Errors | Throws opaque exceptions or returns vague "ok"/"error" strings | Returns `isError: true` with a message naming what happened and suggesting a next step (e.g., "Note not found: {id}. Use list_notes to see available notes.") | Recoverable errors give the model enough information to retry differently or inform the user, rather than reporting a generic failure. |
| Pagination | Returns all notes at once | Cursor-based pagination via KV `list()` with `limit` (1–100, default 20) and `nextCursor` (null when `list_complete`) | Smaller responses reduce context-window consumption. The production implementation returns summaries with a 200-character preview rather than full note bodies. |
| State persistence | Module-level `Map` (may survive multiple requests in the same isolate, but not durable or shared across isolates) | Workers KV via `env.NOTES` binding | A module-level Map may survive multiple requests handled by the same Worker isolate, but it is not durable or shared across isolates and can disappear when an isolate is replaced. KV is a shared store every copy can read. KV is eventually consistent (writes can take up to a minute to propagate), which is acceptable for notes. |
| ID generation | `Math.random().toString(36)` (no format, no uniqueness guarantee) | `crypto.randomUUID()` (UUID v4) validated by `z.string().uuid()` | UUIDs provide a standard format that schemas can validate and that clients can rely on. |
| Metadata size | No check | KV metadata serialized as UTF-8 bytes, rejected if > 1024 bytes | Prevents storing oversized metadata in KV, which has a hard limit. |
| Default values | `data?.title ?? ""` (silent empty) | `body: z.string().trim().max(5000).optional().default("")`, `type: NoteTypeSchema.default("reference")`, `tags: z.array(TagSchema).max(5).optional().default([])` | Explicit defaults in the schema make the contract visible to the model and client, rather than hiding fallback logic in the handler. |

## Key Takeaways

1. **Names, descriptions, and schemas are the primary selection signals.** The model uses the tool name, description, and schema together to decide whether to call a tool. A vague name like `manage_notes` with no description gives the model almost nothing to match against, while specific names like `list_notes` and `delete_note` make intent clear. However, selection is not guaranteed — it depends on the client's tool-search mechanism and the model's reasoning.

2. **One tool per action enables proper annotations and schemas.** A god-tool with an `action` parameter forces all operations to share one schema and one set of annotations. The host cannot distinguish a read from a destructive write, so it must assume the worst case for every call.

3. **Tight schemas are guardrails.** Enums prevent invalid type values. Length limits prevent oversized inputs. UUID format validation catches malformed IDs before they reach the handler. The production schemas enforce these constraints; the bad tool accepts `z.any()` and lets everything through.

4. **Structured output + text summary serves both humans and machines.** `structuredContent` gives code and UIs a reliable, typed result. The text summary keeps the answer readable for the model and the user. Returning only text forces fragile parsing; returning only JSON loses readability.

5. **Recoverable errors turn dead ends into next steps.** An error like `"Note not found: {id}. Use list_notes to see available notes."` tells the model what happened and what to do next. Throwing an opaque exception or returning `"Not found."` leaves the model with no actionable information.

6. **Pagination keeps context small.** Returning all notes at once can flood the model's context window. Cursor-based pagination with a summary (title, type, tags, 200-char preview) and a separate `get_note` tool for full body keeps responses bounded.

7. **Shared storage is required for stateless Workers.** Module-level memory works in local testing but disappears across Worker copies in production. KV (or another shared store) ensures every copy can read the same data.

8. **Annotations are hints, not guarantees.** Hosts that support annotations may use them for permission decisions, but support varies. Setting them correctly is still important — a host that does support them will treat a destructive tool more carefully.