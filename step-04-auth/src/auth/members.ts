import { env } from "cloudflare:workers";
import { z } from "zod";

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
    role: row.role === "admin" || row.role === "owner" ? ("admin" as const) : ("member" as const),
    joinedAt: new Date(row.joinedAt).toISOString(),
  }));
  return { members, hasMore: rows.results.length > limit };
}
