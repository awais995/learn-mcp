import { describe, expect, it } from "vitest";
import { BASE, connect } from "./oauth";

describe("OAuth sign-in", () => {
  it("issues a token for /mcp that names the user's company", async () => {
    const { claims, refreshToken } = await connect("Bilal", `bilal-${crypto.randomUUID()}@example.com`);
    expect(refreshToken).toBeTruthy();

    // A JWT for /mcp only, from our issuer, naming the user and the company.
    expect(claims.iss).toBe(`${BASE}/api/auth`);
    expect([claims.aud].flat()).toContain(`${BASE}/mcp`);
    expect(typeof claims.sub).toBe("string");
    expect(typeof claims.org_id).toBe("string");
  });
});
