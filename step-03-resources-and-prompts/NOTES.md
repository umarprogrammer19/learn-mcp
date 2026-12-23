Live server: https://learn-mcp-step-03.uf-firstmcp.workers.dev/mcp

# Step 03: Resources and Prompts

## Build it with Claude Code

1. **Phase 1: Foundation and Resources**
   - Copied the step-02 codebase
   - Added resource template for notes
   - Implemented resource list and read functionality
   - Updated tests for resource functionality

2. **Phase 2: Notifications and Prompts**
   - Added ServerNotifier to server.ts
   - Implemented notifications for create_note and delete_note
   - Added summarize_notes prompt
   - Updated tests for prompt functionality

## Testing targets

- [x] All tests pass
- [x] Typecheck clean
- [x] Resource functionality works
- [x] Prompt functionality works
- [x] Notification publishing invoked on successful create/delete; not invoked on failure
- [ ] Live notification delivery to subscribers verified end-to-end

## Practice questions

### Answers

1. **What is the purpose of the ResourceTemplate class in MCP?**
   - **Answer:** The ResourceTemplate class in MCP is used to define templates for resources that can be accessed by the model. It provides a way to structure and organize resources, making them easier to manage and retrieve. The template defines the URI pattern and the methods for listing and reading resources.
   - **Why wrong options are wrong:**
     - Option B is incorrect because ResourceTemplate is not specifically for tools but for resources.
     - Option C is incorrect because ResourceTemplate does not handle tool execution but resource access.
     - Option D is incorrect because ResourceTemplate is not used for defining schemas but for resource templates.
   - **Domain:** Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping)
   - **Reference:** [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

2. **How does the summarize_notes prompt work in the context of the notes application?**
   - **Answer:** The summarize_notes prompt generates instructions for the model to summarize notes, optionally filtered by a tag. It retrieves notes from the KV store, filters them by tag if provided, and returns a prompt instructing the model to summarize them.
   - **Why wrong options are wrong:**
     - Option B is incorrect because the prompt does not generate a list of notes but a summary prompt.
     - Option C is incorrect because the prompt does not filter notes by type but by tag.
     - Option D is incorrect because the prompt does not generate a list of tags but a summary prompt.
   - **Domain:** Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping)
   - **Reference:** [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

3. **What is the purpose of the ServerNotifier interface in the MCP server?**
   - **Answer:** The ServerNotifier interface in the MCP server is used to publish notifications to subscribed clients. In this implementation it publishes resource-change notifications through `resourcesChanged()` after successful create and delete operations.
   - **Why wrong options are wrong:**
     - Option B is incorrect because ServerNotifier is not used for handling tool execution but for publishing notifications.
     - Option C is incorrect because ServerNotifier is not used for managing resource templates but for publishing notifications.
     - Option D is incorrect because ServerNotifier is not used for defining schemas but for publishing notifications.
   - **Domain:** Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping)
   - **Reference:** [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

4. **How does the resource list functionality work in the MCP server?**
   - **Answer:** The resource list functionality in the MCP server uses the ResourceTemplate class to define a template for notes. It lists all notes stored in the KV store (up to 100 keys) and returns their metadata as resource entries with `note://{id}` URIs.
   - **Why wrong options are wrong:**
     - Option B is incorrect because the resource list functionality does not retrieve the full content of the notes but only their metadata.
     - Option C is incorrect because the resource list functionality does not filter notes by type.
     - Option D is incorrect because the resource list functionality does not generate a summary of the notes but lists their metadata.
   - **Domain:** Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping)
   - **Reference:** [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

5. **What is the purpose of the summarize_notes prompt in the context of the notes application?**
   - **Answer:** The summarize_notes prompt in the context of the notes application generates a prompt that asks the model to summarize notes, optionally filtered by a tag. It retrieves notes from the KV store, filters them by tag if provided, and returns a prompt instructing the model to summarize them.
   - **Why wrong options are wrong:**
     - Option B is incorrect because the prompt does not generate a list of notes but a summary prompt.
     - Option C is incorrect because the prompt does not filter notes by type but by tag.
     - Option D is incorrect because the prompt does not generate a list of tags but a summary prompt.
   - **Domain:** Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping)
   - **Reference:** [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

6. **How does the resource read functionality work in the MCP server?**
   - **Answer:** The resource read functionality in the MCP server uses the ResourceTemplate class to define a template for notes. It retrieves a single note from the KV store based on the provided URI, validates the URI format, and returns the note's content if found.
   - **Why wrong options are wrong:**
     - Option B is incorrect because the resource read functionality does not list all notes but retrieves a single note.
     - Option C is incorrect because the resource read functionality does not filter notes by type but by URI.
     - Option D is incorrect because the resource read functionality does not generate a summary of the notes but retrieves their content.
   - **Domain:** Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping)
   - **Reference:** [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

## Submission checklist

- [x] All tests pass
- [x] Typecheck clean
- [x] Resource functionality works
- [x] Prompt functionality works
- [x] Notification publishing verified (success and failure cases)
- [ ] Live notification delivery to subscribers verified end-to-end
- [x] NOTES.md written
- [x] Screenshots taken
- [x] Committed and tagged

## References

- [MCP Specification](https://modelcontextprotocol.io/docs/2026-07-28/getting-started/intro)
- [Cloudflare MCP Docs](https://developers.cloudflare.com/agents/model-context-protocol/)
- [Zod 4](https://zod.dev/)
- [Vitest](https://vitest.dev/)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [Workers KV](https://developers.cloudflare.com/workers/learning/using-kv/)
- [MCP SDK v2](https://github.com/modelcontextprotocol/server)
- [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail)

## Reflection

- **What I learned:** How MCP separates model-controlled tools from application-controlled resources (`ResourceTemplate` with `note://{id}`) and user-controlled prompts (`summarize_notes`), plus how `ServerNotifier` (`resourcesChanged()`) signals updates.
- **What was hard, and how I got past it:** Verifying resource listing/reading and notification publishing in automated tests when live end-to-end subscriber notification delivery could not be exercised directly in the client UIs (`claude.png`–`claude2.png`, `chatgpt.png`–`chatgpt4.png` document the working client flows).
- **What I will learn next on my own:** Adding OAuth 2.1 authentication with Better Auth and D1 so every note and resource is scoped to a signed-in user and company in Step 04.