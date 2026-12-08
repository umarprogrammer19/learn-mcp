import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { createServer } from "./server";

// Created once, when an isolate loads this module. The handler calls createServer()
// for every request. We capture the notifier after the handler is created so the
// tool callbacks can publish list-changed events. By the time any request arrives,
// module initialization is complete, so notifier is always set.
let notifier: ServerNotifier | undefined;

export const notifierProxy = {
  resourcesChanged() {
    notifier?.resourcesChanged();
  },
  promptsChanged() {
    notifier?.promptsChanged();
  },
  toolsChanged() {
    notifier?.toolsChanged();
  },
  resourceUpdated(uri: string) {
    notifier?.resourceUpdated(uri);
  },
} satisfies ServerNotifier;

const createServerWithNotifier = () => {
  return createServer(() => notifierProxy);
};

const handler = createMcpHandler(createServerWithNotifier, {
  route: "/mcp",
  legacy: "reject",
});

notifier = handler.notify;

export { handler };

export default {
  fetch: (request, env, ctx) => handler(request, env, ctx),
} satisfies ExportedHandler<Env>;