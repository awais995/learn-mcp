import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpRequest } from "./helpers";
import { BASE, connect } from "./oauth";

function listTools(token: string | undefined): Promise<Response> {
  return exports.default.fetch(mcpRequest(1, "tools/list", {}, undefined, token));
}

describe("/mcp requires a token", () => {
  it("answers 401 with the discovery link when there is no token", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}, undefined, ""));
    expect(res.status).toBe(401);
    // This header is how Claude and ChatGPT find where to sign the user in.
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    // RFC 9728 puts the resource's path (/mcp) after the well-known name.
    const metadataUrl = `${BASE}/.well-known/oauth-protected-resource/mcp`;
    expect(challenge).toContain(`resource_metadata="${metadataUrl}"`);

    // And that link works: it names this server and its sign-in server.
    const meta = await exports.default.fetch(new Request(metadataUrl));
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [`${BASE}/api/auth`] });
  });

  it("answers 401 for a token it didn't sign", async () => {
    const res = await listTools("not-a-real-token");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("serves a caller with a valid token", async () => {
    const { accessToken } = await connect("Sana", `sana-${crypto.randomUUID()}@example.com`);
    const res = await listTools(accessToken);
    expect(res.status).toBe(200);
  });

  it("refuses at once when the user is removed from the company, though the token is still valid", async () => {
    const { accessToken, claims } = await connect("Usman", `usman-${crypto.randomUUID()}@example.com`);
    expect((await listTools(accessToken)).status).toBe(200);

    // An admin removes Usman from the company.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
      .bind(claims.sub, claims.org_id)
      .run();

    const res = await listTools(accessToken);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("no longer a member");
  });
});
