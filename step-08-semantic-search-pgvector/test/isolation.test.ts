import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/copy-demo";
import { withOwnerDb } from "./owner-db";
import { callTool } from "./helpers";
import { connect } from "./oauth";

type Members = { members: { email: string; role: string }[] };
type Answer = { rows: Record<string, unknown>[] };
type Tables = { tables: { table: string; rowsInYourCompany: number }[] };

const newEmail = (name: string) => `${name}-${crypto.randomUUID()}@example.com`;

describe("each company sees only its own sales", () => {
  it("keeps two companies apart, through the real sign-in", async () => {
    // Ayesha's company gets the demo sales; Bilal's company has none.
    const ayesha = await connect("Ayesha", newEmail("ayesha"));
    const bilal = await connect("Bilal", newEmail("bilal"));
    await withOwnerDb((db) => copyDemoCompany(db, String(ayesha.claims.org_id)));

    const hers = await callTool<Answer>("answer_business_question", { question: "top_customers" }, 1, ayesha.accessToken);
    expect(hers.result.structuredContent.rows.length).toBeGreaterThan(0);

    // Every tool, asked by Bilal, sees nothing of Ayesha's company.
    for (const question of ["top_customers", "monthly_revenue", "revenue_by_city", "unsold_products"]) {
      const his = await callTool<Answer>("answer_business_question", { question }, 2, bilal.accessToken);
      expect(his.result.structuredContent.rows).toEqual([]);
    }
    const schema = await callTool<Tables>("describe_schema", {}, 3, bilal.accessToken);
    expect(schema.result.structuredContent.tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);
    const compared = await callTool<{ flat: unknown[]; normalized: unknown[] }>(
      "compare_designs",
      { question: "customer_cities" },
      4,
      bilal.accessToken,
    );
    expect(compared.result.structuredContent.flat).toEqual([]);
    expect(compared.result.structuredContent.normalized).toEqual([]);
    // Two sign-ins, a seeded company and twelve calls: over Neon from far
    // away this can take longer than the 30-second default.
  }, 120_000);

  it("can't be pointed at another company through the tool arguments", async () => {
    const eve = await connect("Eve", newEmail("eve"));
    const reply = await callTool("answer_business_question", { question: "top_customers", org_id: "org_demo" }, 1, eve.accessToken);
    expect(reply.result.isError).toBe(true);
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company for an admin", async () => {
    const email = newEmail("admin");
    const admin = await connect("Admin", email);
    const reply = await callTool<Members>("list_company_members", {}, 1, admin.accessToken);
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.members).toEqual([expect.objectContaining({ email, role: "admin" })]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const hamza = await connect("Hamza", newEmail("hamza"));
    // Hamza is made a member of his company; the next call sees it, because
    // the role is looked up on every request, not read from the token.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?")
      .bind(hamza.claims.sub, hamza.claims.org_id)
      .run();

    const reply = await callTool<Members>("list_company_members", {}, 1, hamza.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("Forbidden (403)");
    expect(reply.result.structuredContent).toBeUndefined();
  });
});
