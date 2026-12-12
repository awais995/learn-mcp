import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcpRequest } from "../helpers";
import { oidcProvider, startFakeIdp } from "../fake-idp";
import { asBrowser, browserSignIn, connect, connectViaSso } from "../oauth";

// Step 7: one company links its own OIDC identity provider, and its staff
// sign in through it. These tests run the whole flow against a pretend IdP
// (test/fake-idp.ts): connect from an MCP client, "Sign in with your
// company", come back, and call tools with the token.
type Companies = { companies: { org_id?: string; name: string; role: string; current: boolean }[] };

const roleIn = async (userId: unknown, orgId: unknown) =>
  (
    await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).first<{ role: string }>()
  )?.role ?? null;

let companyId = "";
let domain = "";

beforeAll(async () => {
  await startFakeIdp();
  // An admin of Acme links Acme's IdP on /company-sso (as a browser session).
  const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
  const admin = await connect("Acme Admin", adminEmail);
  companyId = String(admin.claims.org_id);
  domain = `acme-${crypto.randomUUID().slice(0, 8)}.example`;
  const cookie = await browserSignIn(adminEmail);
  const provider = oidcProvider(companyId, domain);
  const registered = await asBrowser(cookie, "/sso/register", provider);
  expect(registered.status, JSON.stringify(registered.data)).toBe(200);
  // Acme proves it owns the domain. In the tests, as with
  // `npm run auth:sso:verify-domain:local`, that is a direct update instead
  // of a DNS TXT record.
  await env.AUTH_DB.prepare("UPDATE ssoProvider SET domainVerified = 1 WHERE providerId = ?").bind(provider.providerId).run();
});

describe("a company's own identity provider (SSO)", () => {
  it("lands new staff straight in that company, as members", async () => {
    const staff = await connectViaSso(`sana@${domain}`);
    expect(staff.landedOn).toBe("/consent"); // one company: no company screen
    expect(staff.claims.org_id).toBe(companyId);
    expect(await roleIn(staff.claims.sub, companyId)).toBe("member");

    // The token works like any other, with a member's rights.
    const mine = await callTool<Companies>("list_my_companies", {}, 1, staff.accessToken);
    expect(mine.result.structuredContent.companies).toHaveLength(1);
    expect(mine.result.structuredContent.companies[0]).toMatchObject({ role: "member", current: true });
    const admin = await callTool("list_company_members", {}, 2, staff.accessToken);
    expect(admin.result.isError).toBe(true);
    expect(admin.result.content[0]?.text).toContain("Forbidden (403)");
  });

  it("creates no personal company for someone who arrives through SSO", async () => {
    const staff = await connectViaSso(`tahir@${domain}`);
    const n = await env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?").bind(staff.claims.sub).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("shows someone in two companies the company screen, starting on the SSO company, and either choice works", async () => {
    // Umar signed up with a password first, so he has his own company too.
    const email = `umar@${domain}`;
    const own = await connect("Umar", email);
    const ownCompany = String(own.claims.org_id);

    // Nobody has confirmed he owns that mailbox, so SSO won't take over the
    // password account: whoever signed up first with an address could
    // otherwise inherit the real person's company access.
    await expect(connectViaSso(email)).rejects.toThrow("account not linked");
    await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE email = ?").bind(email).run();

    const viaSso = await connectViaSso(email);
    expect(viaSso.landedOn).toBe("/choose-company");
    expect(viaSso.preselected).toBe(companyId);
    expect(viaSso.claims.sub).toBe(own.claims.sub); // the same person, linked by the verified domain
    expect(viaSso.claims.org_id).toBe(companyId);

    // A role per company: member at Acme, still admin of his own.
    expect(await roleIn(own.claims.sub, companyId)).toBe("member");
    expect(await roleIn(own.claims.sub, ownCompany)).toBe("admin");

    // Each token speaks for one company. Picking the other one on the
    // company screen gives a token for that one instead.
    const other = await connectViaSso(email, ownCompany);
    expect(other.claims.org_id).toBe(ownCompany);
    const listed = await callTool<Companies>("list_my_companies", {}, 1, other.accessToken);
    expect(listed.result.structuredContent.companies.map((c) => c.role).sort()).toEqual(["admin", "member"]);
    expect(listed.result.structuredContent.companies.find((c) => c.current)?.role).toBe("admin");
  });

  it("adds a removed member back on their next SSO sign-in, so removal must also happen in the IdP", async () => {
    const staff = await connectViaSso(`vania@${domain}`);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(staff.claims.sub, companyId).run();
    // Removed: the old token stops working on its next call.
    const refused = await exports.default.fetch(
      mcpRequest(1, "tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings", staff.accessToken),
    );
    expect(refused.status).toBe(403);
    // But the IdP still vouches for her, so signing in again re-adds her.
    const again = await connectViaSso(`vania@${domain}`);
    expect(again.claims.org_id).toBe(companyId);
    expect(await roleIn(again.claims.sub, companyId)).toBe("member");
  });

  it("serves the admin page that links a provider", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/company-sso"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Link your company's identity provider");
  });
});
