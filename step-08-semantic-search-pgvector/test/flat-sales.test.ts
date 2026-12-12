import { describe, expect, it } from "vitest";
import { withOwnerDb } from "./owner-db";

// Migration 0001 ran on this run's own database before the tests started
// (test/db/test-database.ts). Other tests copy the spreadsheet into their own
// companies, so every query here looks at the demo company only. These check the spreadsheet arrived with the
// problems the next migrations exist to fix.
describe("staging.flat_sales", () => {
  it("holds a year of order lines for the demo company", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ lines: number; orders: number; first: string; last: string; companies: string[] }>(
        `SELECT count(*)::int AS lines, count(DISTINCT order_no)::int AS orders,
                min(order_date)::text AS first, max(order_date)::text AS last,
                array_agg(DISTINCT org_id) AS companies
           FROM staging.flat_sales WHERE org_id = 'org_demo'`,
      ),
    );
    expect(rows[0]).toMatchObject({ lines: 279, orders: 139, first: "2025-12-03", last: "2026-11-26" });
    expect(rows[0]?.companies).toEqual(["org_demo"]);
  });

  it("has cells with several products in them (not 1NF)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ n: number }>(`SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'org_demo' AND product_name LIKE '%;%'`),
    );
    expect(rows[0]?.n).toBe(4);
  });

  it("gives one customer two cities (an update anomaly)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ customer_email: string }>(
        `SELECT customer_email FROM staging.flat_sales WHERE org_id = 'org_demo'
          GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1`,
      ),
    );
    expect(rows.map((r) => r.customer_email)).toEqual(["orders@harborcafe.example"]);
  });
});
