import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/copy-demo";
import { sharedTenant } from "./tenancy/route";
import { forTenant } from "../src/db/client";
import { createOrder } from "../src/sales/create-order";
import { callTool, signedInOwner } from "./helpers";
import { connect } from "./oauth";
import { withOwnerDb } from "./owner-db";

type Created = {
  order_no: string;
  order_date: string;
  customer: string;
  items: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
};

const CUSTOMER = "accounts@greenleaf.example"; // Green Leaf Grocers in the demo data
const PENS = "Blue Ballpoint Pens (box of 50)"; // list price 7.25
const PAPER = "A4 Copy Paper (500 sheets)"; // list price 6.00

beforeAll(async () => {
  await withOwnerDb((db) => copyDemoCompany(db, signedInOwner().orgId));
});

async function orderCount(): Promise<number> {
  const { rows } = await withOwnerDb((db) =>
    db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [signedInOwner().orgId]),
  );
  return rows[0]!.n;
}

describe("create_order", () => {
  it("creates the order and its lines, copying today's list price", async () => {
    const reply = await callTool<Created>("create_order", {
      customer_email: "ACCOUNTS@greenleaf.example", // case doesn't matter
      items: [
        { product: PENS, quantity: 3 },
        { product: "a4 copy paper (500 sheets)", quantity: 10 },
      ],
    });
    expect(reply.result.isError).toBeFalsy();
    const order = reply.result.structuredContent;
    expect(order.order_no).toMatch(/^SO-\d+$/);
    expect(order.customer).toBe("Green Leaf Grocers");
    expect(order.order_date).toBe(new Date().toISOString().slice(0, 10));
    expect(order.items).toEqual([
      { product: PENS, quantity: 3, unit_price: 7.25, line_total: 21.75 },
      { product: PAPER, quantity: 10, unit_price: 6, line_total: 60 },
    ]);
    expect(order.total).toBe(81.75);

    // In the database: one order, recorded as created by the signed-in user,
    // with the prices on its lines.
    const { orgId, userId } = signedInOwner();
    const { rows } = await withOwnerDb((db) =>
      db.query<{ created_by: string; lines: number; total: string }>(
        `SELECT o.created_by, count(i.*)::int AS lines, sum(i.quantity * i.unit_price)::text AS total
           FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_no = $2 GROUP BY o.created_by`,
        [orgId, order.order_no],
      ),
    );
    expect(rows[0]).toEqual({ created_by: userId, lines: 2, total: "81.75" });

    // It shows up as the newest order.
    const page = await callTool<{ orders: { order_no: string }[] }>("list_orders", { limit: 1 });
    expect(page.result.structuredContent.orders[0]?.order_no).toBe(order.order_no);
  });

  it("keeps the price an order was sold at when the list price changes", async () => {
    const { orgId } = signedInOwner();
    const sold = (await callTool<Created>("create_order", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 1 }] })).result
      .structuredContent;
    await withOwnerDb((db) => db.query("UPDATE products SET list_price = 9.99 WHERE org_id = $1 AND name = $2", [orgId, PENS]));
    try {
      const { rows } = await withOwnerDb((db) =>
        db.query<{ unit_price: string }>(
          `SELECT i.unit_price::text FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
            WHERE o.org_id = $1 AND o.order_no = $2`,
          [orgId, sold.order_no],
        ),
      );
      expect(rows[0]?.unit_price).toBe("7.25");
      const next = (await callTool<Created>("create_order", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 1 }] })).result
        .structuredContent;
      expect(next.items[0]?.unit_price).toBe(9.99);
    } finally {
      await withOwnerDb((db) => db.query("UPDATE products SET list_price = 7.25 WHERE org_id = $1 AND name = $2", [orgId, PENS]));
    }
  });

  it("saves nothing when any step of the order fails", async () => {
    const before = await orderCount();
    const { orgId, userId } = signedInOwner();
    // The order and its lines are written, then something fails before
    // COMMIT: the transaction must take all of it back.
    await expect(
      forTenant(sharedTenant(orgId), async (db) => {
        await createOrder(db, orgId, userId, { customerEmail: CUSTOMER, orderDate: "2026-12-01", items: [{ product: PENS, quantity: 1 }] });
        throw new Error("failure after the lines were written");
      }),
    ).rejects.toThrow("failure after");
    expect(await orderCount()).toBe(before);
  });

  it("gives every order its own number when several are created at once", async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        callTool<Created>("create_order", { customer_email: CUSTOMER, items: [{ product: PAPER, quantity: i + 1 }] }, i + 1),
      ),
    );
    const numbers = replies.map((r) => r.result.structuredContent.order_no);
    expect(replies.every((r) => !r.result.isError)).toBe(true);
    expect(new Set(numbers).size).toBe(5);
  });
});

describe("create_order refuses, clearly, and saves nothing", () => {
  it("an unknown product, listing the names it knows", async () => {
    const before = await orderCount();
    const reply = await callTool("create_order", {
      customer_email: CUSTOMER,
      items: [{ product: PENS, quantity: 1 }, { product: "Gold Pens", quantity: 1 }],
    });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain('No product named "Gold Pens"');
    expect(reply.result.content[0]?.text).toContain(PAPER);
    expect(reply.result.content[0]?.text).toContain("Nothing was saved");
    expect(await orderCount()).toBe(before);
  });

  it("an unknown customer", async () => {
    const reply = await callTool("create_order", { customer_email: "nobody@example.com", items: [{ product: PENS, quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("No customer with the email nobody@example.com");
  });

  it("a date in the future", async () => {
    const reply = await callTool("create_order", { customer_email: CUSTOMER, order_date: "2999-01-01", items: [{ product: PENS, quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("in the future");
  });

  it.each([
    ["no items", { customer_email: CUSTOMER, items: [] }],
    ["a zero quantity", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 0 }] }],
    ["a fractional quantity", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 1.5 }] }],
    ["the same product twice", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 1 }, { product: PENS.toUpperCase(), quantity: 2 }] }],
    ["a price", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 1, unit_price: 0.01 }] }],
    ["a company", { customer_email: CUSTOMER, org_id: "org_demo", items: [{ product: PENS, quantity: 1 }] }],
    ["an email that isn't one", { customer_email: "green leaf", items: [{ product: PENS, quantity: 1 }] }],
  ])("%s", async (_, args) => {
    const before = await orderCount();
    const reply = await callTool("create_order", args);
    expect(reply.result.isError).toBe(true);
    expect(await orderCount()).toBe(before);
  });

  it("another company's customer, as if it didn't exist", async () => {
    // The demo customer belongs to the demo company and to this file's
    // company, not to a new user's company.
    const other = await connect("Other", `other-${crypto.randomUUID()}@example.com`);
    const reply = await callTool("create_order", { customer_email: CUSTOMER, items: [{ product: PENS, quantity: 1 }] }, 1, other.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("No customer with the email");
  });
});
