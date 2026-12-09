import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { getAuth } from "./auth";
import type { Caller, Role } from "./caller";

// Better Auth's roles mapped to ours. The creator of a company is an admin
// (creatorRole in config.ts); "owner" is Better Auth's built-in top role,
// which we treat as admin. Anything else gets the least rights.
function toRole(memberRole: string): Role {
  return memberRole === "admin" || memberRole === "owner" ? "admin" : "member";
}

// A JSON-RPC error with an HTTP status, for requests with a valid token that
// we still refuse.
function refuse(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status });
}

// The verified token claims requireMcpAuth hands us (a JWT payload).
type TokenClaims = Parameters<Parameters<typeof requireMcpAuth>[1]>[1];

type McpForward = (request: Request, authInfo: AuthInfo) => Promise<Response>;

// Wraps the MCP handler so every /mcp request must carry a valid access
// token. requireMcpAuth (from @better-auth/mcp) checks the JWT's signature
// against our signing keys, its issuer, its audience (this server's /mcp URL
// only) and its expiry. With no token, or a bad one, it answers 401 with
//   WWW-Authenticate: Bearer resource_metadata="<url>/.well-known/oauth-protected-resource"
// which is how Claude and ChatGPT discover where to sign the user in.
export function protectMcp(forward: McpForward): (request: Request) => Promise<Response> {
  const resource = new URL("/mcp", env.BETTER_AUTH_URL).toString();
  let guarded: ((request: Request) => Promise<Response>) | undefined;

  return (request) => {
    // Built on the first request, like the auth instance itself.
    guarded ??= requireMcpAuth(getAuth(), (req, claims) => withCaller(req, claims, resource, forward), { resource });
    return guarded(request);
  };
}

async function withCaller(request: Request, claims: TokenClaims, resource: string, forward: McpForward) {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string") {
    return refuse(403, "This connection has no company. Disconnect the app and connect it again.");
  }

  // The role is read from the database on every request, never from the
  // token: if an admin removes or demotes this user, the very next call
  // sees it, even though their token is still valid for a while.
  const membership = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!membership) {
    return refuse(403, "You are no longer a member of the company this connection is for.");
  }

  const caller: Caller = { userId, orgId, role: toRole(membership.role) };
  const authHeader = request.headers.get("authorization") ?? "";
  const clientId = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "unknown";

  return forward(request, {
    token: authHeader.replace(/^Bearer\s+/i, ""),
    clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
    ...(claims.exp !== undefined && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { caller },
  });
}
