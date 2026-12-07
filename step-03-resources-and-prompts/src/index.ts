import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls createServer() to build a fresh McpServer.
// Each server gets the handler's notifier, so a tool can announce a change to
// every client holding a subscriptions/listen stream open on this handler.
// (The arrow function runs per request, long after mcpHandler is assigned.)
const mcpHandler = createMcpHandler(() => createServer(mcpHandler.notify), { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
