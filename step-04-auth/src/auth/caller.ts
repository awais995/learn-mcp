import type { AuthInfo } from "@modelcontextprotocol/server";

// Who is calling, resolved once per request in src/auth/protect-mcp.ts and
// handed to every tool, resource and prompt. The company comes only from the
// verified token, chosen when the user connected; the role comes from the
// member table on this request. No tool ever takes either as input.
export type Role = "admin" | "member";

export type Caller = {
  userId: string;
  orgId: string;
  role: Role;
};

// The caller travels to the server factory inside the MCP SDK's AuthInfo
// (in its extra field), the standard way to pass verified identity to an
// MCP server.
export function callerFromAuthInfo(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller as Caller | undefined;
  // protect-mcp.ts always sets it, so a missing caller is a bug, never a
  // reason to serve the request anonymously.
  if (!caller) throw new Error("No verified caller on this MCP request");
  return caller;
}
