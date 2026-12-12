import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/copy-demo";
import { withOwnerDb } from "./owner-db";
import { QUESTION_NAMES } from "../src/sales/questions";
import { callTool, mcpRequest, signedInOwner } from "./helpers";

type Table = { table: string; primaryKey: string[]; foreignKeys: { columns: string[] }[]; rowsInYourCompany: number };
type Answer = { columns: string[]; rows: Record<string, string | number | null>[]; truncated: boolean };
type Comparison = { differences: { key: string; flat: unknown; normalized: unknown }[]; unreadableFlatRows: number; why: string };

// This file's signed-in user (test/sign-in.ts) gets its own copy of the demo
// sales, the same way the seed script gives you yours.
beforeAll(async () => {
  await withOwnerDb((db) => copyDemoCompany(db, signedInOwner().orgId));
});

describe("the tool list", () => {
  it("has the sales and company tools, read-only except the five that write, and no notes tools", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    const body = (await res.json()) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[] };
    };
    const tools = body.result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_settings",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "search_sales_policy",
      "update_company_settings",
    ]);
    const writes = ["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document"];
    const destructive = ["remove_member", "add_policy_document"];
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writes.includes(tool.name));
      expect(tool.annotations?.destructiveHint, tool.name).toBe(destructive.includes(tool.name));
    }
  });
});

describe("describe_schema", () => {
  it("describes the five tables, with the company first in every key", async () => {
    const reply = await callTool<{ tables: Table[] }>("describe_schema", {});
    expect(reply.result.isError).toBeFalsy();
    const tables = reply.result.structuredContent.tables;
    expect(tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    for (const t of tables) {
      expect(t.primaryKey[0]).toBe("org_id");
      for (const fk of t.foreignKeys) expect(fk.columns[0]).toBe("org_id");
    }
    expect(tables.find((t) => t.table === "order_items")?.rowsInYourCompany).toBe(283);
  });

  it("refuses any argument, such as a table name", async () => {
    const reply = await callTool("describe_schema", { table: "user" });
    expect(reply.result.isError).toBe(true);
  });
});

describe("answer_business_question", () => {
  it.each(QUESTION_NAMES)("answers %s", async (question) => {
    const reply = await callTool<Answer>("answer_business_question", { question });
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.columns.length).toBeGreaterThan(0);
  });

  it("adds up the months to the year's revenue", async () => {
    const reply = await callTool<Answer>("answer_business_question", { question: "monthly_revenue", limit: 25 });
    const total = reply.result.structuredContent.rows.reduce((sum, r) => sum + Number(r.revenue), 0);
    expect(total).toBeCloseTo(7273.4, 2);
    expect(reply.result.structuredContent.rows).toHaveLength(12);
  });

  it("says when the limit cut the answer off", async () => {
    // ChatGPT once reported 10 of the 12 months as the whole year, because
    // nothing told it rows were missing.
    const cut = await callTool<Answer>("answer_business_question", { question: "monthly_revenue" });
    expect(cut.result.structuredContent.rows).toHaveLength(10);
    expect(cut.result.structuredContent.truncated).toBe(true);
    expect(cut.result.content[0]?.text).toContain("Truncated");

    const full = await callTool<Answer>("answer_business_question", { question: "monthly_revenue", limit: 12 });
    expect(full.result.structuredContent.rows).toHaveLength(12);
    expect(full.result.structuredContent.truncated).toBe(false);
  });

  it("narrows to a period", async () => {
    const reply = await callTool<Answer>("answer_business_question", {
      question: "monthly_revenue",
      from: "2026-07-01",
      to: "2026-07-31",
    });
    expect(reply.result.structuredContent.rows.map((r) => r.month)).toEqual(["2026-07"]);
  });

  it("shows the price change kept on old orders", async () => {
    const reply = await callTool<Answer>("answer_business_question", { question: "price_changes" });
    expect(reply.result.structuredContent.rows).toContainEqual({
      product: "A4 Copy Paper (500 sheets)",
      lowest_price_paid: 5.5,
      highest_price_paid: 6,
      list_price: 6,
    });
  });

  it("never takes SQL, a company or an unknown question", async () => {
    const withSql = await callTool("answer_business_question", { question: "top_products", sql: "SELECT * FROM customers" });
    const withOrg = await callTool("answer_business_question", { question: "top_products", org_id: "org_demo" });
    const unknown = await callTool("answer_business_question", { question: "everything" });
    const badDates = await callTool("answer_business_question", { question: "top_products", from: "2026-08-01", to: "2026-07-01" });
    for (const reply of [withSql, withOrg, unknown, badDates]) expect(reply.result.isError).toBe(true);
  });
});

describe("compare_designs", () => {
  it("shows the customer with two cities in the spreadsheet", async () => {
    const reply = await callTool<Comparison>("compare_designs", { question: "customer_cities" });
    expect(reply.result.structuredContent.differences).toEqual([
      { key: "Harbor Café", flat: "Karachi, Lahore", normalized: "Lahore" },
    ]);
  });

  it("shows the category typed two ways", async () => {
    const reply = await callTool<Comparison>("compare_designs", { question: "revenue_by_category" });
    const keys = reply.result.structuredContent.differences.map((d) => d.key);
    expect(keys).toContain("Ink and Toner");
  });

  it("shows revenue lost to cells with several products", async () => {
    const reply = await callTool<Comparison>("compare_designs", { question: "revenue_total" });
    const [diff] = reply.result.structuredContent.differences;
    expect(diff?.normalized).toBe(7273.4);
    expect(Number(diff?.flat)).toBeLessThan(7273.4);
    expect(reply.result.structuredContent.unreadableFlatRows).toBe(4);
  });
});
