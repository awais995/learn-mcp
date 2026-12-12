import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { inTenant } from "../../scripts/tenant";
import { tenantKey } from "../../src/tenant";
import { callTool, mcpRequest } from "../helpers";
import { asBrowser, browserSignIn, connect, connectToCompany, reconnectSignedIn } from "../oauth";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";

const newEmail = (name: string) => `${name}-${crypto.randomUUID()}@example.com`.toLowerCase();

type Settings = { currency: string; fiscal_year_start_month: number; sales_threshold: number; is_default: boolean };
type Invite = { accept_link: string; email: string; role: string; renewed: boolean };
type Companies = { companies: { name: string; role: string; current: boolean }[]; how_to_switch: string };

function setRole(claims: Record<string, unknown>, role: string) {
  return env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, claims.sub, claims.org_id).run();
}
function verifyEmail(email: string) {
  return env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE email = ?").bind(email).run();
}
const invitationId = (link: string) => new URL(link).searchParams.get("id") ?? "";

describe("company settings: stored per company, cached per company, admins change them", () => {
  it("starts on clearly marked defaults", async () => {
    const { accessToken } = await connect("Iqra", newEmail("iqra"));
    const reply = await callTool<Settings>("get_company_settings", {}, 1, accessToken);
    expect(reply.result.structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0, is_default: true });
    expect(reply.result.content[0]?.text).toContain("No admin has set");
  });

  it("lets an admin change them, clears the cache, and the next read sees the change", async () => {
    const { accessToken, claims } = await connect("Javed", newEmail("javed"));
    const key = tenantKey({ orgId: String(claims.org_id) }, "settings");

    await callTool("get_company_settings", {}, 1, accessToken);
    expect(await env.CACHE.get(key, "json")).toMatchObject({ is_default: true }); // cached under org:<orgId>:settings

    const saved = await callTool<Settings>("update_company_settings", { currency: "PKR", sales_threshold: 25000 }, 2, accessToken);
    expect(saved.result.isError, saved.result.content[0]?.text).toBeFalsy();
    expect(await env.CACHE.get(key)).toBeNull(); // cleared on update

    const after = await callTool<Settings>("get_company_settings", {}, 3, accessToken);
    // The field not given (fiscal year) kept its value.
    expect(after.result.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 1, sales_threshold: 25000, is_default: false });
  });

  it("refuses a member with a 403-style error and changes nothing", async () => {
    const { accessToken, claims } = await connect("Kiran", newEmail("kiran"));
    await setRole(claims, "member");
    const reply = await callTool("update_company_settings", { currency: "EUR" }, 1, accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("Forbidden (403)");
    // Members may still read them.
    const read = await callTool<Settings>("get_company_settings", {}, 2, accessToken);
    expect(read.result.structuredContent.currency).toBe("USD");
  });

  it("keeps two companies' settings and cache entries apart", async () => {
    const a = await connect("Laila", newEmail("laila"));
    const b = await connect("Moin", newEmail("moin"));
    await callTool("update_company_settings", { currency: "GBP", fiscal_year_start_month: 4 }, 1, a.accessToken);
    await callTool("get_company_settings", {}, 2, a.accessToken);
    const theirs = await callTool<Settings>("get_company_settings", {}, 3, b.accessToken);
    expect(theirs.result.structuredContent).toMatchObject({ currency: "USD", is_default: true });
    expect(tenantKey({ orgId: String(a.claims.org_id) }, "settings")).not.toBe(tenantKey({ orgId: String(b.claims.org_id) }, "settings"));
  });

  it("rejects bad values before saving", async () => {
    const { accessToken } = await connect("Nida", newEmail("nida"));
    for (const bad of [{}, { currency: "rupees" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, { sales_threshold: 1.234 }]) {
      const reply = await callTool("update_company_settings", bad, 1, accessToken);
      expect(reply.result.isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("stores an enterprise company's settings in its own database", async () => {
    const { accessToken, claims } = await connect("Osman", newEmail("osman"));
    const orgId = String(claims.org_id);
    await withOwnerDb((db) =>
      inTenant(db, orgId, () =>
        db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [orgId]),
      ),
    );
    await callTool("update_company_settings", { currency: "AED" }, 1, accessToken);
    const count = (run: typeof withOwnerDb) =>
      run((db) => inTenant(db, orgId, async () => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [orgId])).rows[0]!.n));
    expect(await count(withEnterpriseOwnerDb)).toBe(1);
    expect(await count(withOwnerDb)).toBe(0);
  });
});

describe("invitations: an admin invites, only the verified invited email accepts", () => {
  it("refuses a member", async () => {
    const { accessToken, claims } = await connect("Parveen", newEmail("parveen"));
    await setRole(claims, "member");
    const reply = await callTool("invite_member", { email: newEmail("x") }, 1, accessToken);
    expect(reply.result.content[0]?.text).toContain("Forbidden (403)");
  });

  it("gives the admin a link, renews instead of duplicating, and refuses a current member", async () => {
    const admin = await connect("Qadir", newEmail("qadir"));
    const invitee = newEmail("rabia");
    const first = await callTool<Invite>("invite_member", { email: invitee }, 1, admin.accessToken);
    expect(first.result.structuredContent).toMatchObject({ email: invitee, role: "member", renewed: false });
    expect(first.result.structuredContent.accept_link).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);

    const again = await callTool<Invite>("invite_member", { email: invitee.toUpperCase(), role: "admin" }, 2, admin.accessToken);
    expect(again.result.structuredContent).toMatchObject({ role: "admin", renewed: true });
    expect(invitationId(again.result.structuredContent.accept_link)).toBe(invitationId(first.result.structuredContent.accept_link));

    // The invitation is for the caller's company, from the token.
    const row = await env.AUTH_DB.prepare("SELECT organizationId, inviterId FROM invitation WHERE id = ?")
      .bind(invitationId(first.result.structuredContent.accept_link))
      .first();
    expect(row).toEqual({ organizationId: admin.claims.org_id, inviterId: admin.claims.sub });

    const self = await callTool("invite_member", { email: await emailOf(admin.claims.sub) }, 3, admin.accessToken);
    expect(self.result.content[0]?.text).toContain("already a member");
  });

  it("serves the accept page", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/accept-invitation?id=abc"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Join a company on Stockroom");
  });

  it("lets only the invited, verified email accept, then the new member reconnects into the company", async () => {
    const admin = await connect("Saad", newEmail("saad"));
    const inviteeEmail = newEmail("tania");
    const strangerEmail = newEmail("umer");
    await connect("Tania", inviteeEmail); // accounts of their own, with their own companies
    await connect("Umer", strangerEmail);

    const invite = await callTool<Invite>("invite_member", { email: inviteeEmail }, 1, admin.accessToken);
    const id = invitationId(invite.result.structuredContent.accept_link);

    // Someone else, even verified, isn't the recipient.
    await verifyEmail(strangerEmail);
    const stranger = await asBrowser(await browserSignIn(strangerEmail), "/organization/accept-invitation", { invitationId: id });
    expect(stranger.status).toBe(403);

    // The invitee with an unverified email can't accept yet.
    const unverified = await asBrowser(await browserSignIn(inviteeEmail), "/organization/accept-invitation", { invitationId: id });
    expect(unverified.status).toBe(403);
    expect(JSON.stringify(unverified.data)).toMatch(/verif/i);

    // Verified, they can.
    await verifyEmail(inviteeEmail);
    const accepted = await asBrowser(await browserSignIn(inviteeEmail), "/organization/accept-invitation", { invitationId: id });
    expect(accepted.status, JSON.stringify(accepted.data)).toBe(200);
    const member = await env.AUTH_DB.prepare("SELECT m.role AS role FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? AND m.organizationId = ?")
      .bind(inviteeEmail, admin.claims.org_id)
      .first();
    expect(member).toEqual({ role: "member" });

    // To work there, they reconnect and pick the company. list_my_companies
    // shows both, and says how to switch.
    const there = await connectToCompany(inviteeEmail, String(admin.claims.org_id));
    expect(there.claims.org_id).toBe(admin.claims.org_id);
    const mine = await callTool<Companies>("list_my_companies", {}, 2, there.accessToken);
    expect(mine.result.structuredContent.companies).toHaveLength(2);
    expect(mine.result.structuredContent.companies[0]).toMatchObject({ role: "member", current: true });
    expect(mine.result.structuredContent.how_to_switch).toMatch(/connect it again/);
  });
});

async function emailOf(userId: unknown): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(userId).first<{ email: string }>();
  return row!.email;
}

describe("remove_member: admins only, and the removed person loses access on their next call", () => {
  it("refuses a member, and refuses an admin removing themselves", async () => {
    const admin = await connect("Vaneeza", newEmail("vaneeza"));
    const self = await callTool("remove_member", { email: await emailOf(admin.claims.sub) }, 1, admin.accessToken);
    expect(self.result.content[0]?.text).toContain("can't remove yourself");
    const stranger = await callTool("remove_member", { email: newEmail("nobody") }, 2, admin.accessToken);
    expect(stranger.result.content[0]?.text).toContain("not a member");

    await setRole(admin.claims, "member");
    const asMember = await callTool("remove_member", { email: newEmail("x") }, 3, admin.accessToken);
    expect(asMember.result.content[0]?.text).toContain("Forbidden (403)");
  });

  it("removes the member, refuses their next call, and deletes their refresh tokens for the company", async () => {
    const admin = await connect("Wajid", newEmail("wajid"));
    const memberEmail = newEmail("yasmin");
    await connect("Yasmin", memberEmail);
    const invite = await callTool<Invite>("invite_member", { email: memberEmail }, 1, admin.accessToken);
    await verifyEmail(memberEmail);
    await asBrowser(await browserSignIn(memberEmail), "/organization/accept-invitation", {
      invitationId: invitationId(invite.result.structuredContent.accept_link),
    });
    const yasmin = await connectToCompany(memberEmail, String(admin.claims.org_id));
    expect((await callTool("list_orders", {}, 2, yasmin.accessToken)).result.isError).toBeFalsy();
    const refreshTokens = () =>
      env.AUTH_DB.prepare("SELECT count(*) AS n FROM oauthRefreshToken WHERE userId = ? AND referenceId = ?")
        .bind(yasmin.claims.sub, admin.claims.org_id)
        .first<{ n: number }>();
    expect((await refreshTokens())?.n).toBeGreaterThan(0);

    const removed = await callTool("remove_member", { email: memberEmail.toUpperCase() }, 3, admin.accessToken);
    expect(removed.result.isError, removed.result.content[0]?.text).toBeFalsy();

    const res = await exports.default.fetch(mcpRequest(4, "tools/call", { name: "list_orders", arguments: {} }, "list_orders", yasmin.accessToken));
    expect(res.status).toBe(403);
    expect((await refreshTokens())?.n).toBe(0);
    // Their own company is untouched.
    expect(await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE userId = ?").bind(yasmin.claims.sub).first()).toEqual({ n: 1 });
  });
});

describe("one person in two companies, reconnecting while still signed in", () => {
  it("picks each company in turn, and the company screen never comes back after a choice", async () => {
    // Zara has her own company and joins Bilal's as a member.
    const zaraEmail = newEmail("zara");
    const zara = await connect("Zara", zaraEmail);
    const bilal = await connect("Bilal", newEmail("bilal"));
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), bilal.claims.org_id, zara.claims.sub, new Date().toISOString())
      .run();
    const cookie = await browserSignIn(zaraEmail);

    for (const orgId of [bilal.claims.org_id, zara.claims.org_id, bilal.claims.org_id]) {
      const conn = await reconnectSignedIn(cookie, String(orgId));
      expect(conn.screens).toEqual(["/choose-company", "/consent"]);
      expect(conn.claims.org_id).toBe(orgId);
      const listed = await callTool<Companies>("list_my_companies", {}, 1, conn.accessToken);
      expect(listed.result.structuredContent.companies.find((c) => c.current)?.role).toBe(orgId === bilal.claims.org_id ? "member" : "admin");
    }
  });
});
