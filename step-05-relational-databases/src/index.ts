import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth/auth";
import { callerFromAuthInfo } from "./auth/caller";
import { renderAuthPage } from "./auth/pages";
import { protectMcp } from "./auth/protect-mcp";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls the factory to build a fresh McpServer for that
// request's verified caller (passed in as the SDK's authInfo).
// Each server gets the handler's notifier, so a tool can announce a change to
// every client holding a subscriptions/listen stream open on this handler.
// (The arrow function runs per request, long after mcpHandler is assigned.)
const mcpHandler = createMcpHandler(({ authInfo }) => createServer(mcpHandler.notify, callerFromAuthInfo(authInfo)), {
  route: "/mcp",
});

// /mcp only after the token is verified and the caller's role looked up.
const protectedMcp = protectMcp((request, authInfo) => mcpHandler.fetch(request, { authInfo }));

// The endpoints an MCP client running in a browser (such as the MCP
// Inspector) must reach from another origin: discovery, the signing keys,
// client registration and the token exchange. None of them uses cookies, so
// any origin may read them, and credentials are never allowed.
const PUBLIC_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

function isPublicOAuthEndpoint(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register"
  );
}

function withCors(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
  return copy;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      // A browser's CORS preflight carries no token by design, so it goes
      // straight to the MCP handler, which answers it with its own CORS and
      // Origin checks. Every real request still needs a valid token.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      return protectedMcp(request);
    }

    // Better Auth: its API (sign-in, OAuth authorize, token, JWKS, client
    // registration) and the discovery documents clients read after a 401:
    // /.well-known/oauth-protected-resource and
    // /.well-known/oauth-authorization-server/api/auth.
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      if (isPublicOAuthEndpoint(url.pathname)) {
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PUBLIC_CORS });
        return withCors(await getAuth().handler(request), PUBLIC_CORS);
      }
      // Everything else (sign-in, consent, companies) is only for our own
      // pages: no CORS headers, and Better Auth rejects other Origins.
      return getAuth().handler(request);
    }

    // The sign-in, choose-company and consent pages.
    if (request.method === "GET") {
      const authPage = renderAuthPage(url.pathname);
      if (authPage) return authPage;
    }

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
