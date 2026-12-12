import type { AuthInfo } from "@modelcontextprotocol/server";

// The tenant context: who is calling, for which company, with what rights,
// on which tier. Resolved ONCE per request by resolveTenant() (resolve.ts),
// from the verified token plus a fresh look at the membership table, and
// handed to every tool, resource and prompt handler.
//
//   orgId      the company. Only from the token's org_id claim, which the user
//              picked when they connected. A token speaks for one company for
//              its whole life; to work in another, they reconnect.
//   userId     the person. Only from the token's sub claim.
//   role       what they may do in that company, read from the member table
//              on THIS request, never from the token, so a demotion counts on
//              the next call.
//   tier       where the company's data lives: "shared" (shared tables with
//              row-level security) or "enterprise" (its own Neon database),
//              read from the tenants table (migration 0009).
//   database   for an enterprise company, the Hyperdrive binding of its own
//              database (on the allowlist in databases.ts); null when shared.
//              Tools never look at tier or database: the router does
//              (router.ts), inside forTenant().
//   requestId  one id per request, for log lines and, later, the envelope on
//              background work started by this request.
//
// No tool, resource or prompt takes any of these as input.
export type Role = "admin" | "member";
export type Tier = "shared" | "enterprise";

export type TenantContext = {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  readonly tier: Tier;
  readonly database: string | null;
  readonly requestId: string;
};

// The context travels from src/auth/protect-mcp.ts to the server factory
// inside the MCP SDK's AuthInfo (its extra field), the standard way to pass
// verified identity to an MCP server.
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const ctx = authInfo?.extra?.tenant as TenantContext | undefined;
  // protect-mcp.ts always sets it, so a missing context is a bug, never a
  // reason to serve the request anonymously.
  if (!ctx) throw new Error("No tenant context on this MCP request");
  return ctx;
}
