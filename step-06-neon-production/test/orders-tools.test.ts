import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/copy-demo";
import { callTool, signedInOwner } from "./helpers";
import { connect } from "./oauth";
import { withOwnerDb } from "./owner-db";

type Order = { order_no: string; order_date: string; customer: string; city: string; items: number; units: number; total: number };
type Page = { orders: Order[]; next_cursor: string | null };
type Summary = {
  rows: { group: string; detail: string | null; orders: number; units: number; revenue: number; share_of_revenue: number }[];
  totals: { orders: number; units: number; revenue: number; groups: number };
  truncated: boolean;
};

// This file's signed-in user gets its own copy of the demo sales (139 orders
// over 12 months, $7,273.40), the same way the seed script gives you yours.
beforeAll(async () => {
  await withOwnerDb((db) => copyDemoCompany(db, signedInOwner().orgId));
});

// Follows next_cursor to the end and returns every order seen.
async function allPages(args: Record<string, unknown>): Promise<{ orders: Order[]; pages: number }> {
  const orders: Order[] = [];
  let cursor: string | null | undefined;
  let pages = 0;
  do {
    const reply = await callTool<Page>("list_orders", { ...args, ...(cursor ? { cursor } : {}) }, ++pages);
    expect(reply.result.isError).toBeFalsy();
    orders.push(...reply.result.structuredContent.orders);
    cursor = reply.result.structuredContent.next_cursor;
  } while (cursor && pages < 20);
  return { orders, pages };
}

const newestFirst = (orders: Order[]) => orders.every((o, i) => i === 0 || orders[i - 1]!.order_date >= o.order_date);

describe("list_orders", () => {
  it("returns a small first page, newest first, with a cursor for the next", async () => {
    const reply = await callTool<Page>("list_orders", {});
    const page = reply.result.structuredContent;
    expect(page.orders).toHaveLength(20);
    expect(newestFirst(page.orders)).toBe(true);
    expect(page.next_cursor).toEqual(expect.any(String));
    expect(reply.result.content[0]?.text).toContain("next_cursor");
  });

  it("pages through every order exactly once", async () => {
    const { orders, pages } = await allPages({ limit: 50 });
    expect(pages).toBe(3);
    expect(orders).toHaveLength(139);
    expect(new Set(orders.map((o) => o.order_no)).size).toBe(139);
    expect(newestFirst(orders)).toBe(true);
    // The pages add up to the same revenue as the totals.
    expect(orders.reduce((sum, o) => sum + o.total, 0)).toBeCloseTo(7273.4, 2);
  });

  it("filters by customer, product and dates", async () => {
    const harbor = await allPages({ customer: "HARBOR", limit: 50 });
    expect(harbor.orders.length).toBeGreaterThan(0);
    expect(harbor.orders.every((o) => o.customer.startsWith("Harbor"))).toBe(true);

    const { orgId } = signedInOwner();
    const { rows } = await withOwnerDb((db) =>
      db.query<{ n: number }>(
        `SELECT count(DISTINCT i.order_id)::int AS n FROM order_items i
           JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE i.org_id = $1 AND p.name ILIKE '%toner%'`,
        [orgId],
      ),
    );
    const toner = await allPages({ product: "toner", limit: 50 });
    expect(toner.orders).toHaveLength(rows[0]!.n);

    const march = await allPages({ from: "2026-03-01", to: "2026-03-31" });
    expect(march.orders.length).toBeGreaterThan(0);
    expect(march.orders.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);
  });

  it("treats % and _ in a filter as plain text", async () => {
    const reply = await callTool<Page>("list_orders", { customer: "%%" });
    expect(reply.result.structuredContent.orders).toEqual([]);
  });

  it("refuses a cursor made for other filters, or one it didn't make", async () => {
    const first = await callTool<Page>("list_orders", { limit: 5 });
    const cursor = first.result.structuredContent.next_cursor!;
    const other = await callTool<Page>("list_orders", { limit: 5, customer: "harbor", cursor });
    expect(other.result.isError).toBe(true);
    expect(other.result.content[0]?.text).toContain("different filters");

    const forged = btoa(JSON.stringify({ v: 1, date: "2099-01-01", id: 1, filters: {}, org_id: "org_demo" }));
    const reply = await callTool<Page>("list_orders", { cursor: forged });
    expect(reply.result.isError).toBe(true);
  });

  it("refuses dates in the wrong order and unknown arguments", async () => {
    expect((await callTool("list_orders", { from: "2026-05-01", to: "2026-04-01" })).result.isError).toBe(true);
    expect((await callTool("list_orders", { org_id: "org_demo" })).result.isError).toBe(true);
    expect((await callTool("list_orders", { limit: 500 })).result.isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("totals by month, oldest first, adding up to the year", async () => {
    const reply = await callTool<Summary>("get_sales_summary", { group_by: "month" });
    const s = reply.result.structuredContent;
    expect(s.rows).toHaveLength(12);
    expect(s.truncated).toBe(false);
    expect(s.rows.map((r) => r.group)).toEqual([...s.rows.map((r) => r.group)].sort());
    expect(s.rows.reduce((sum, r) => sum + r.revenue, 0)).toBeCloseTo(7273.4, 2);
    expect(s.totals).toEqual({ orders: 139, units: expect.any(Number), revenue: 7273.4, groups: 12 });
  });

  it("ranks products and customers, and says when the list is cut off", async () => {
    const products = (await callTool<Summary>("get_sales_summary", { group_by: "product", limit: 5 })).result;
    const p = products.structuredContent;
    expect(p.rows).toHaveLength(5);
    expect(p.truncated).toBe(true);
    expect(p.totals.revenue).toBeCloseTo(7273.4, 2); // the whole period, not the 5 rows
    expect(p.rows.every((r, i) => i === 0 || p.rows[i - 1]!.revenue >= r.revenue)).toBe(true);
    expect(p.rows[0]!.detail).toEqual(expect.any(String)); // the category
    expect(products.content[0]?.text).toContain(`Showing 5 of ${p.totals.groups}`);

    const customers = (await callTool<Summary>("get_sales_summary", { group_by: "customer", limit: 25 })).result.structuredContent;
    expect(customers.truncated).toBe(false);
    expect(customers.rows).toHaveLength(customers.totals.groups);
    expect(customers.rows.reduce((sum, r) => sum + r.share_of_revenue, 0)).toBeCloseTo(100, 0);
  });

  it("narrows to a period", async () => {
    const s = (await callTool<Summary>("get_sales_summary", { group_by: "month", from: "2026-03-01", to: "2026-03-31" })).result
      .structuredContent;
    expect(s.rows.map((r) => r.group)).toEqual(["2026-03"]);
    expect(s.totals.revenue).toBe(s.rows[0]!.revenue);
  });

  it("refuses an unknown grouping", async () => {
    expect((await callTool("get_sales_summary", { group_by: "city" })).result.isError).toBe(true);
  });
});

describe("another company", () => {
  it("sees no orders and no sales", async () => {
    const other = await connect("Other", `other-${crypto.randomUUID()}@example.com`);
    const page = await callTool<Page>("list_orders", {}, 1, other.accessToken);
    expect(page.result.structuredContent).toEqual({ orders: [], next_cursor: null });
    const s = await callTool<Summary>("get_sales_summary", { group_by: "customer" }, 2, other.accessToken);
    expect(s.result.structuredContent.rows).toEqual([]);
    expect(s.result.structuredContent.totals).toEqual({ orders: 0, units: 0, revenue: 0, groups: 0 });
  });
});
