import { exports } from "cloudflare:workers";

// Every 2026-07-28 request describes itself: protocol version, client info and
// capabilities travel in _meta (and the version and method in headers), with
// no initialize handshake and no session.
const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export function mcpRequest(id: number, method: string, params: Record<string, unknown>, toolName?: string): Request {
  const headers: Record<string, string> = {
    // Real HTTP clients always send Host, and the handler rejects requests
    // without an allowed one (DNS-rebinding protection). A Request built in a
    // test has none, so set it explicitly.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (toolName) headers["mcp-name"] = toolName;

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
}

export type ToolResult<T> = {
  id: number;
  result: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent: T;
  };
};

// Calls one tool through the real /mcp endpoint and returns the JSON-RPC reply.
export async function callTool<T>(name: string, args: Record<string, unknown>, id = 1): Promise<ToolResult<T>> {
  const res = await exports.default.fetch(mcpRequest(id, "tools/call", { name, arguments: args }, name));
  return (await res.json()) as ToolResult<T>;
}
