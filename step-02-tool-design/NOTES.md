https://learn-mcp-step-02.uf-firstmcp.workers.dev/mcp

# Step 02: Designing Good Tools — Notes

## Production Tools

Four tools defined in `src/server.ts`, each with structured output, annotations, and recoverable errors.

### list_notes

- **Description:** "List notes with cursor-based pagination. Returns note summaries (title, type, tags, timestamps, preview) without full bodies. Use the cursor from the previous response to fetch the next page."
- **Input:** `cursor` (optional string), `limit` (integer, 1–100, default 20)
- **Output:** `{ notes: NoteSummary[], nextCursor: string | null }`
- **Annotations:** readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true
- **Behavior:** Reads from Workers KV using `prefix: "demo:note:"`. Returns summaries with 200-char preview. Cursor is null when `list_complete` is true.

### get_note

- **Description:** "Retrieve a single note by its UUID, including the full body content."
- **Input:** `id` (required, UUID format)
- **Output:** Full `Note` object (id, title, body, type, tags, createdAt, updatedAt)
- **Annotations:** readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true
- **Behavior:** Reads from KV by key. Returns recoverable error ("Note not found: {id}. Use list_notes to see available notes.") if note does not exist.

### create_note

- **Description:** "Create a new note with title, optional body, type (task, reference, meeting), and up to 5 tags. Returns the created note with its generated UUID."
- **Input:** `title` (required, trimmed, 1–120 chars), `body` (optional, trimmed, max 5000, default ""), `type` (enum: task/reference/meeting, default "reference"), `tags` (optional array, max 5, each max 30 chars, default [])
- **Output:** Full `Note` object with generated UUID
- **Annotations:** readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false
- **Behavior:** Generates `crypto.randomUUID()`, stores in KV with metadata. Checks metadata size ≤ 1024 bytes (UTF-8). Returns recoverable error if metadata exceeds limit.

### delete_note

- **Description:** "Delete a note by its UUID. Returns an error if the note does not exist."
- **Input:** `id` (required, UUID format)
- **Output:** `{ deleted: true, id }`
- **Annotations:** readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false
- **Behavior:** Checks existence first. Returns recoverable error if note does not exist. Deletes from KV.

## Workers KV Binding

- **Binding name:** `NOTES`
- **Key prefix:** `demo:note:`
- **Storage:** Note JSON as value, summary metadata alongside it
- **Metadata size check:** Serialized as UTF-8 bytes, rejected if > 1024 bytes
- **Consistency:** Eventually consistent (writes can take up to a minute to propagate across regions)
- **Namespace IDs:** Configured in `wrangler.jsonc` (production + preview)

## Implementation Decisions

- Stateless server: no state in Worker memory; all data in KV
- Zod 4 strict schemas (`z.strictObject`) reject unknown keys
- Structured content (`structuredContent`) alongside text summary on every tool
- Annotations set per tool to reflect read vs. write vs. destructive behavior
- Recoverable errors via `isError: true` with actionable messages
- Cursor-based pagination via KV `list()` with `limit` and `nextCursor`
- UUID validation via `z.string().uuid()`
- Module-level in-memory `Map` avoided (demonstrated as anti-pattern in `src/bad-tool.ts`)

## Bad Tool Comparison

`src/bad-tool.ts` contains a deliberately poorly designed `manage_notes` god-tool demonstrating 13 anti-patterns:

1. Vague name ("manage_notes")
2. No description
3. God-tool with `action` parameter (list/get/create/delete in one)
4. No annotations (compatible hosts receive no read-only or destructive hints)
5. No outputSchema (text-only output)
6. Loose schema (`action: z.string()`, `data: z.any()`)
7. No `.describe()` on parameters
8. Module-level `Map` state (not durable or shared across isolates)
9. Weak input validation (no UUID, no length limits, no enum)
10. No pagination
11. Poor error handling (throws opaque errors, returns vague "ok"/"error" strings)
12. No next-step hints in errors
13. Weak ID generation (`Math.random()` instead of `crypto.randomUUID()`)

Full comparison: `src/bad-vs-good.md`

## Tool Selection Testing

### Test Scenarios (natural language, no tool names mentioned)

| # | Prompt | Expected Tool | Claude | ChatGPT |
|---|---|---|---|---|
| 1 | "I just spoke with Ali at Karachi Foods — he wants a price list by Friday. Can you save that so I don't forget?" | create_note | ✅ | ✅ |
| 2 | "What notes do I have so far?" | list_notes | ✅ | ✅ |
| 3 | "Can you pull up the note about Karachi Foods? I need the full details." | get_note | ✅ (listed first to find UUID) | ✅ |
| 4 | "Show me my notes in batches of two." | list_notes (pagination) | ✅ | ✅ |
| 5 | "I don't need the Karachi Foods note anymore — please remove it." | delete_note | ✅ (listed first to find UUID) | ✅ |

### Observations

- Both Claude and ChatGPT selected the correct tool for every prompt.
- For `get_note` and `delete_note`, both clients first called `list_notes` to discover the note UUID. This is expected behavior.
- Live Claude and ChatGPT pagination test: batch size 2, one note returned, nextCursor null.
- Automated pagination test: 5 notes fetched across 3 pages (2 + 2 + 1), with unique IDs and no duplicates.
- No tool name or description changes were needed — all five prompts triggered the intended tools on the first try.

## Deployment

- Deployed to Cloudflare Workers as `learn-mcp-step-02`
- KV namespace bound as `NOTES`
- compatibility_date: 2026-12-08
- 48/48 tests passing, typecheck clean

## Practice Questions

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

**1. B.** Annotations tell the host about side effects, and hosts use them for confirmation prompts. (A) relies on a word match that hosts don't use, (C) is a request the model may ignore, and (D) shows the damage only after it's done.

*Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping). Read:* [17.2 How does the model pick the right tool?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/)

**2. A.** The coordinator answers a quick question in the project conversation and sends new work to a thread, telling you which. (B) and (C) misdescribe that routing, and (D) is false: unrelated tasks in one message become separate threads.

*These app details were checked against Anthropic's docs in December 2026, and the app's names may change.*

*Domain 3, Claude Code (3.1 Claude Code Operation). Read:* [12.6 Many sessions at once: a coordinator, threads and side chats](https://agentfactory.panaversity.org/building-ai-workers/agentic-coding/many-sessions/)

**3. C.** Small, paged results keep the model's context for the conversation. (A) caps the size but still sends full text and hides older notes, (B) speeds up the server but returns the same large result, and (D) trims a little formatting while every note's full text still fills the context.

*Domain 6, Prompt and Context Engineering (6.1 Context Management for Long-Running Sessions). Read:* [17.2 How does the model pick the right tool?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/)

**4. D.** Any copy of the Worker may answer the next call, so state must live in a store every copy can read, here Workers KV. (A), (B) and (C) describe behaviour Workers don't have.

*Domain 8, Tools and MCP (8.2 MCP Server Development and Integration). Read:* [17.4 What if a different copy answers the next call?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/stateless-servers/)

**5. A.** A clear, recoverable error says what happened and what to do next. (B) gives the model nothing to act on, (C) returns wrong data, and (D) treats a tool result as a transport failure.

*Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping). Read:* [17.3 What should a tool say when it fails?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/errors-that-say-what-to-do-next/)

**6. B.** With one tool, a harmless list call and a delete share one schema and one set of annotations, so the host can't treat them differently. (A), (C) and (D) are not true.

*Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping). Read:* [17.2 How does the model pick the right tool?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/)

**7. D.** Structured content gives code something reliable to read, and the text summary keeps the answer readable. (A) builds a fragile parser, (B) makes people read JSON, and (C) drops the readable summary.

*Domain 6, Prompt and Context Engineering (6.3 Structured Output and Defensive Parsing). Read:* [14.4 Data models and schemas](https://agentfactory.panaversity.org/building-ai-workers/structuring-programs/data-models-and-schemas/)

**8. A.** You can't stop a model from reading text, so you label it as data and limit what any instruction can make the server do. (B) is a keyword filter that's easy to bypass, (C) moves the burden to users, and (D) is not a guarantee.

*Domain 7, Security and Safety (7.1 Prompt Injection and Jailbreak Defense). Read:* [17.7 What if a record tells the AI what to do?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/untrusted-output/)

**9. C.** KV trades consistency for fast reads, which suits notes. (A) and (B) invent causes, and (D) is wrong, because the value does arrive everywhere, just not instantly.

*Domain 1, Agents and Workflows (1.1 Architecture and Runtime Selection). Read:* [17.4 What if a different copy answers the next call?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/stateless-servers/)

**10. D.** A specific brief with a check and a plan to review keeps the change small and verifiable. (A) still leaves the goal vague, (B) removes the plan you'd review, and (C) lets the author judge its own change after it is made.

*Domain 3, Claude Code (3.1 Claude Code Operation). Read:* [12.3 Permissions, and plan before you act](https://agentfactory.panaversity.org/building-ai-workers/agentic-coding/permissions-and-plan/)

## Completion checklist

- [x] Server deployed to Cloudflare Workers (`learn-mcp-step-02`) — live `/mcp` URL recorded above
- [x] 4 production tools implemented with annotations (list_notes, get_note, create_note, delete_note)
- [x] Bad-tool comparison (`src/bad-tool.ts`, `src/bad-vs-good.md`) documenting 13 anti-patterns
- [x] Structured output + recoverable errors on every tool
- [x] Cursor-based pagination (KV `list()` with `limit` + `nextCursor`)
- [x] Workers KV binding (`NOTES`, prefix `demo:note:`) configured
- [x] 48/48 tests passing (`npm test`)
- [x] Typecheck clean (`tsc`)
- [x] Tool selection verified in Claude (5/5 prompts correct)
- [x] Tool selection verified in ChatGPT (5/5 prompts correct)
- [x] Pagination verified: live client (batch 2, 1 note, null cursor) and automated (5 notes, 3 pages 2+2+1, no dupes)
- [x] Screenshots committed: `claude.png`, `chatgpt.png`
- [x] NOTES.md starts with live `/mcp` URL
- [x] Practice questions answered (1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D)
- [x] Reflection completed (3 lines)
- [x] Tagged `step-02-done` and pushed (do in GitHub Desktop)
- [ ] Submitted via form (fork URL, step, live server URL)

## Reflection

- **What I learned:** I learned how to design focused MCP tools with clear names, descriptions, strict Zod schemas, structured outputs, annotations, and recoverable errors. I also learned how to use Cloudflare Workers KV for persistent storage and cursor-based pagination.
- **What was hard, and how I got past it:** Understanding the new stateless MCP protocol, configuring Workers KV correctly, handling pagination, and testing tool selection across Claude and ChatGPT were the most challenging parts.
- **What I will learn next on my own:** I will learn how to build more advanced MCP applications with user authentication, user-specific data isolation, and additional real-world features.