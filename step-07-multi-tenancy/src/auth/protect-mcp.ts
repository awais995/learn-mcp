import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { getAuth } from "./auth";
import { resolveTenant } from "../tenant";

// A JSON-RPC error with an HTTP status, for requests with a valid token that
// we still refuse (403), or can't serve right now (503).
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
    guarded ??= requireMcpAuth(getAuth(), (req, claims) => withTenant(req, claims, resource, forward), { resource });
    return guarded(request);
  };
}

// Resolves the tenant context once for this request (src/tenant/resolve.ts)
// and hands it to the MCP handler. A refusal never reaches the server.
async function withTenant(request: Request, claims: TokenClaims, resource: string, forward: McpForward) {
  const resolved = await resolveTenant(claims);
  if (!resolved.ok) return refuse(resolved.status, resolved.message);

  const authHeader = request.headers.get("authorization") ?? "";
  const clientId = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "unknown";

  return forward(request, {
    token: authHeader.replace(/^Bearer\s+/i, ""),
    clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
    ...(claims.exp !== undefined && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { tenant: resolved.ctx },
  });
}
