import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// SSO with a real identity provider needs a test IdP (Okta, Entra ID), so
// these tests cover our rules around it: who may register a provider, for
// which company, and that an unverified domain can't sign anyone in.
const BASE = "http://localhost";

let ipCounter = 0;
async function post(path: string, body: unknown, cookie = ""): Promise<Response> {
  ipCounter += 1;
  return exports.default.fetch(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie, "cf-connecting-ip": `192.0.2.${ipCounter}` },
      body: JSON.stringify(body),
    }),
  );
}

// Signs up a new user and returns their session cookie and company.
async function newUser(name: string) {
  const res = await post("/sign-up/email", { name, email: `${name}-${crypto.randomUUID()}@example.com`, password: "correct-horse-battery" });
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const { user } = (await res.json()) as { user: { id: string } };
  const member = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.id).first<{ organizationId: string }>();
  return { cookie, userId: user.id, orgId: member!.organizationId };
}

function oidcProvider(orgId: string | undefined, domain: string) {
  return {
    providerId: `acme-${crypto.randomUUID().slice(0, 8)}`,
    issuer: "https://idp.acme.example",
    domain,
    ...(orgId && { organizationId: orgId }),
    oidcConfig: {
      clientId: "stockroom",
      clientSecret: "test-client-secret",
      skipDiscovery: true,
      authorizationEndpoint: "https://idp.acme.example/authorize",
      tokenEndpoint: "https://idp.acme.example/token",
      jwksEndpoint: "https://idp.acme.example/jwks",
    },
  };
}

describe("registering a company's SSO provider", () => {
  it("requires a company", async () => {
    const admin = await newUser("admin");
    const res = await post("/sso/register", oidcProvider(undefined, "acme.example"), admin.cookie);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("organizationId is required");
  });

  it("lets a company admin register one, pending domain verification", async () => {
    const admin = await newUser("admin");
    const res = await post("/sso/register", oidcProvider(admin.orgId, `acme-${crypto.randomUUID().slice(0, 8)}.example`), admin.cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { domainVerified?: boolean; domainVerificationToken?: string };
    expect(body.domainVerified).toBeFalsy();
    expect(body.domainVerificationToken).toBeTruthy();
  });

  it("refuses a member", async () => {
    const admin = await newUser("admin");
    const member = await newUser("member");
    // Make member part of admin's company, as a member.
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), admin.orgId, member.userId, new Date().toISOString())
      .run();
    const res = await post("/sso/register", oidcProvider(admin.orgId, "member-try.example"), member.cookie);
    expect(res.status).toBe(403);
  });

  it("can't sign anyone in until the domain is verified", async () => {
    const admin = await newUser("admin");
    const domain = `unverified-${crypto.randomUUID().slice(0, 8)}.example`;
    expect((await post("/sso/register", oidcProvider(admin.orgId, domain), admin.cookie)).status).toBe(200);

    const res = await post("/sign-in/sso", { email: `staff@${domain}`, callbackURL: "/sign-in" });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("domain has not been verified");
  });
});
