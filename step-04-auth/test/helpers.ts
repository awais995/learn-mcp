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

// The access token sent with every /mcp request (see test/sign-in.ts).
let defaultToken: string | undefined;

export function useToken(token: string | undefined): void {
  defaultToken = token;
}

// The company and user of this file's signed-in user, read from the token,
// for tests that put something in KV themselves.
export function signedInOwner(): { orgId: string; userId: string } {
  const payload = (defaultToken ?? "").split(".")[1] ?? "";
  const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { org_id: string; sub: string };
  return { orgId: claims.org_id, userId: claims.sub };
}

export function mcpRequest(
  id: number,
  method: string,
  params: Record<string, unknown>,
  toolName?: string,
  token: string | undefined = defaultToken,
): Request {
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
  if (token) headers.authorization = `Bearer ${token}`;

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
// Pass a token to call as someone other than this file's signed-in user.
export async function callTool<T>(
  name: string,
  args: Record<string, unknown>,
  id = 1,
  token: string | undefined = defaultToken,
): Promise<ToolResult<T>> {
  const res = await exports.default.fetch(mcpRequest(id, "tools/call", { name, arguments: args }, name, token));
  return (await res.json()) as ToolResult<T>;
}
