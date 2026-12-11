import { env } from "cloudflare:workers";
import { z } from "zod";
import { toRole } from "../tenant";
import { getAuth } from "./auth";

// The people in one company, read from Better Auth's tables in D1.
export const CompanyMember = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("What the member may do in the company: admin or member."),
  joinedAt: z.string().describe("When they joined the company, in ISO 8601 format (UTC)."),
});
export type CompanyMember = z.infer<typeof CompanyMember>;

// One page of a company's members, oldest first. The company always comes
// from the verified caller, never from tool input.
export async function listCompanyMembers(
  orgId: string,
  limit: number,
  offset: number,
): Promise<{ members: CompanyMember[]; hasMore: boolean }> {
  // Ask for one extra row to learn whether there is another page.
  const rows = await env.AUTH_DB.prepare(
    `SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY m.createdAt, u.id
      LIMIT ? OFFSET ?`,
  )
    .bind(orgId, limit + 1, offset)
    .all<{ userId: string; name: string; email: string; role: string; joinedAt: string | number }>();

  const members = rows.results.slice(0, limit).map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    role: toRole(row.role),
    joinedAt: new Date(row.joinedAt).toISOString(),
  }));
  return { members, hasMore: rows.results.length > limit };
}

// ---------------------------------------------------------------------------
// Step 7: the user's companies, and an admin inviting and removing members.
//
// Better Auth's organization plugin has endpoints for these, but they expect
// a signed-in BROWSER session (a cookie), and the connector only has an OAuth
// access token. So the tools write through Better Auth's own database adapter
// (the same tables and shapes the plugin uses), always for ctx.orgId from the
// verified token, and the tools check the caller's admin role themselves.
// The invitee accepts on a page of this server (/accept-invitation), signed
// in, through the plugin's own accept endpoint.

type Ctx = { orgId: string; userId: string };

// A clear, expected refusal (not a member, already invited, yourself). The
// tool turns its message into a recoverable error.
export class MemberActionError extends Error {}

async function authAdapter() {
  return (await getAuth().$context).adapter;
}

export const MyCompany = z.object({
  name: z.string().describe("The company's name."),
  role: z.enum(["admin", "member"]).describe("Your role there."),
  current: z.boolean().describe("True for the company this connection works in."),
});
export type MyCompany = z.infer<typeof MyCompany>;

// Every company the signed-in user belongs to, the current one first. Only
// the caller's own memberships: the query is by ctx.userId.
export async function listMyCompanies(ctx: Ctx): Promise<MyCompany[]> {
  const rows = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY o.name, o.id
      LIMIT 100`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return rows.results
    .map((row) => ({ name: row.name, role: toRole(row.role), current: row.id === ctx.orgId }))
    .sort((a, b) => Number(b.current) - Number(a.current));
}

export const INVITATION_DAYS = 7;

export type Invitation = { id: string; email: string; role: "admin" | "member"; expiresAt: string; renewed: boolean };

// Invites an email address into ctx.orgId. Inviting the same address again
// while the invitation is pending renews it (new expiry, the role given now)
// instead of making a second one.
export async function inviteMember(ctx: Ctx, rawEmail: string, role: "admin" | "member"): Promise<Invitation> {
  const email = rawEmail.trim().toLowerCase();
  const already = await env.AUTH_DB.prepare(
    `SELECT 1 AS ok FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first();
  if (already) throw new MemberActionError(`${email} is already a member of this company.`);

  const adapter = await authAdapter();
  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const pending = await adapter.findOne<{ id: string }>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
  });
  if (pending) {
    await adapter.update({ model: "invitation", where: [{ field: "id", value: pending.id }], update: { role, expiresAt } });
    return { id: pending.id, email, role, expiresAt: expiresAt.toISOString(), renewed: true };
  }
  const created = await adapter.create<{ id: string }>({
    model: "invitation",
    data: { organizationId: ctx.orgId, email, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: ctx.userId },
  });
  return { id: created.id, email, role, expiresAt: expiresAt.toISOString(), renewed: false };
}

export type RemovedMember = { name: string; email: string; role: "admin" | "member" };

// Removes a member of ctx.orgId by email. Their next /mcp call is refused at
// once (src/tenant/resolve.ts re-reads membership on every request), and
// their refresh tokens and consents for this company are deleted, so their
// app can't get a new token for it either (book field guide F9).
export async function removeMember(ctx: Ctx, rawEmail: string): Promise<RemovedMember> {
  const email = rawEmail.trim().toLowerCase();
  const target = await env.AUTH_DB.prepare(
    `SELECT m.id AS memberId, u.id AS userId, u.name AS name, u.email AS email, m.role AS role
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first<{ memberId: string; userId: string; name: string; email: string; role: string }>();
  if (!target) throw new MemberActionError(`${email} is not a member of this company.`);
  if (target.userId === ctx.userId) {
    throw new MemberActionError("You can't remove yourself. Ask another admin of this company to do it.");
  }

  const adapter = await authAdapter();
  await adapter.delete({ model: "member", where: [{ field: "id", value: target.memberId }] });
  const theirs = [
    { field: "userId", value: target.userId },
    { field: "referenceId", value: ctx.orgId },
  ];
  await adapter.deleteMany({ model: "oauthRefreshToken", where: theirs });
  await adapter.deleteMany({ model: "oauthAccessToken", where: theirs });
  await adapter.deleteMany({ model: "oauthConsent", where: theirs });
  return { name: target.name, email: target.email, role: toRole(target.role) };
}
