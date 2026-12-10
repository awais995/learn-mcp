import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { authOptions } from "../src/auth/config";

const BASE = "http://localhost";

function get(path: string): Promise<Response> {
  return exports.default.fetch(new Request(BASE + path));
}

async function signUp(name: string, email: string): Promise<Response> {
  return exports.default.fetch(
    new Request(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      // Better Auth checks the Origin of browser requests (CSRF protection).
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ name, email, password: "correct-horse-battery" }),
    }),
  );
}

describe("discovery metadata", () => {
  it("serves the protected resource metadata for /mcp", async () => {
    const res = await get("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { resource: string; authorization_servers: string[] };
    expect(meta.resource).toBe(`${BASE}/mcp`);
    expect(meta.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("serves authorization server metadata that prefers CIMD and keeps DCR as a fallback", async () => {
    const res = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(res.status).toBe(200);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(`${BASE}/api/auth`);
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
    expect(meta.code_challenge_methods_supported).toContain("S256");
  });

  it("publishes the token signing keys", async () => {
    const res = await get("/api/auth/jwks");
    expect(res.status).toBe(200);
    const jwks = (await res.json()) as { keys: unknown[] };
    expect(jwks.keys.length).toBeGreaterThan(0);
  });
});

describe("companies", () => {
  it("creates a personal company with the new user as its admin", async () => {
    const res = await signUp("Ayesha", "ayesha@example.com");
    expect(res.status).toBe(200);
    const { user } = (await res.json()) as { user: { id: string } };

    const member = await env.AUTH_DB.prepare(
      "SELECT m.role, o.name FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ?",
    )
      .bind(user.id)
      .all<{ role: string; name: string }>();
    expect(member.results).toEqual([{ role: "admin", name: "Ayesha's company" }]);

    // Signing in again starts a session with that company already chosen.
    const signIn = await exports.default.fetch(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ email: "ayesha@example.com", password: "correct-horse-battery" }),
      }),
    );
    expect(signIn.status).toBe(200);
    const { token } = (await signIn.json()) as { token: string };
    const session = await env.AUTH_DB.prepare("SELECT activeOrganizationId FROM session WHERE token = ?")
      .bind(token)
      .first<{ activeOrganizationId: string | null }>();
    const org = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
      .bind(user.id)
      .first<{ organizationId: string }>();
    expect(session?.activeOrganizationId).toBe(org?.organizationId);
  });
});

describe("sign-in pages", () => {
  it.each(["/sign-in", "/choose-company", "/consent"])("serves %s and refuses to be framed", async (path) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("security settings", () => {
  it("refuses to start with a missing or short secret", () => {
    expect(() => authOptions({ AUTH_DB: env.AUTH_DB, BETTER_AUTH_SECRET: "short", BETTER_AUTH_URL: BASE })).toThrow(
      /BETTER_AUTH_SECRET/,
    );
  });

  it("lets browser MCP clients read discovery, but not our sign-in API", async () => {
    const origin = "https://inspector.example";
    const meta = await exports.default.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`, { headers: { origin } }));
    expect(meta.headers.get("access-control-allow-origin")).toBe("*");
    expect(meta.headers.get("access-control-allow-credentials")).toBeNull();

    const signIn = await exports.default.fetch(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email: "x@example.com", password: "whatever-password" }),
      }),
    );
    expect(signIn.status).toBe(403); // Better Auth refuses an Origin it doesn't trust
    expect(signIn.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers a CORS preflight on /mcp instead of demanding a token", async () => {
    const res = await exports.default.fetch(
      new Request(`${BASE}/mcp`, {
        method: "OPTIONS",
        headers: { origin: "http://localhost:6274", "access-control-request-method": "POST" },
      }),
    );
    expect(res.status).not.toBe(401);
  });
});
