import { McpServer } from "@modelcontextprotocol/server";

// The factory. The handler calls it for every request, so each request gets its
// own server. Never move the McpServer outside this function.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  // The tools (greet and get_time) are registered here in the next stage.

  return server;
}
