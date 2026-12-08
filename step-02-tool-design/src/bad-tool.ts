// src/bad-tool.ts
// ⚠️ TEACHING ARTIFACT — deliberately poorly designed.
// NOT registered in the production MCP server (src/server.ts).
// Exists only to demonstrate what NOT to do.
// A learner may optionally call registerBadTool(server) locally to see the difference.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ❌ Anti-pattern: state kept in module-level memory.
// A module-level Map may survive multiple requests handled by the same Worker isolate,
// but it is not durable or shared across isolates and can disappear when an isolate
// is replaced. Workers may run in many copies, so a note stored here is invisible
// to other copies.
interface BadNote {
  id: string;
  title: string;
  body: string;
  type: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

const notes = new Map<string, BadNote>();

export function registerBadTool(server: McpServer): void {
  // ❌ Anti-pattern: vague name ("manage_notes" tells the model nothing specific)
  // ❌ Anti-pattern: no description (model has no contract)
  // ❌ Anti-pattern: god-tool with action parameter (list/get/create/delete in one)
  // ❌ Anti-pattern: no annotations (compatible hosts receive no read-only or destructive hints)
  // ❌ Anti-pattern: no outputSchema (no structured output)
  server.registerTool(
    "manage_notes",
    {
      inputSchema: z.object({
        // ❌ Anti-pattern: loose string instead of enum
        action: z.string(),
        // ❌ Anti-pattern: z.any() — accepts anything, no validation
        data: z.any().optional(),
      }),
    },
    async ({ action, data }) => {
      // ❌ Anti-pattern: no input validation on action or data fields

      if (action === "list") {
        // ❌ Anti-pattern: no pagination — returns everything at once
        // ❌ Anti-pattern: text-only output, no structuredContent
        const all = Array.from(notes.values());
        if (all.length === 0) {
          return { content: [{ type: "text", text: "No notes." }] };
        }
        const lines = all.map(
          (n) => `${n.id}: ${n.title} (${n.type}) - ${n.body.slice(0, 50)}`,
        );
        return {
          content: [{ type: "text", text: lines.join("\n") }],
        };
      }

      if (action === "get") {
        // ❌ Anti-pattern: no UUID format validation on data.id
        const id = data?.id;
        const note = notes.get(id);
        if (!note) {
          // ❌ Anti-pattern: vague error, no next-step hint
          return { content: [{ type: "text", text: "Not found." }] };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(note) }],
        };
      }

      if (action === "create") {
        // ❌ Anti-pattern: no required-field check, no length limits, no enum
        const title = data?.title ?? "";
        const body = data?.body ?? "";
        const type = data?.type ?? "note";
        const tags = data?.tags ?? [];
        const now = new Date().toISOString();
        const id = Math.random().toString(36).slice(2); // ❌ weak ID, not UUID
        const note: BadNote = {
          id,
          title,
          body,
          type,
          tags,
          createdAt: now,
          updatedAt: now,
        };
        notes.set(id, note);
        // ❌ Anti-pattern: bare "ok" with no useful identifier
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "delete") {
        const id = data?.id;
        // ❌ Anti-pattern: no existence check before delete — silently succeeds
        notes.delete(id);
        // ❌ Anti-pattern: bare success, no confirmation of what was deleted
        return { content: [{ type: "text", text: "done" }] };
      }

      // ❌ Anti-pattern: opaque error for unknown action
      throw new Error("bad action");
    },
  );
}