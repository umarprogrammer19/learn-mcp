import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when an isolate (one running copy of the Worker) loads this
// module. The handler calls createServer() again for every request.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
  // Serve the 2026-07-28 spec only. The library's default is "stateless", which
  // also serves older clients that start with an `initialize` handshake, so
  // deleting this line would turn that back on.
  legacy: "reject",
});

// The handler is wrapped in an object on purpose: Wrangler would treat a
// function used as the default export as a WorkerEntrypoint class.
export default {
  fetch: (request, env, ctx) => handler(request, env, ctx),
} satisfies ExportedHandler<Env>;
