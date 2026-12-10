import { describe, expect, it } from "vitest";
import { copyDemoCompany, DEMO_ORG_ID } from "../scripts/copy-demo";
import type { Db } from "../src/db/client";
import { withOwnerDb } from "./owner-db";

// Migrations 0002 to 0004 ran on this run's own database before the tests
// (test/db/test-database.ts). These check the 3NF tables hold the same sales
// as the spreadsheet, without its anomalies, and that the keys keep every
// company's rows to itself.

// Runs fn in a transaction that is always rolled back, so a test can try
// changes without leaving them behind for the next test.
function inRollback<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

async function postgresErrorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("the 3NF sales tables", () => {
  it("hold every customer, product, order and line of the demo company once", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
                (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
                (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
        [DEMO_ORG_ID],
      ),
    );
    // 279 spreadsheet rows, 4 of them holding two products: 283 lines.
    expect(rows[0]).toEqual({ categories: 5, customers: 12, products: 14, orders: 139, order_items: 283 });
  });

  it("add up to the same revenue as the spreadsheet", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ normalized: string; flat: string }>(
        `SELECT (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = $1)::text AS normalized,
                (SELECT sum(trim(part.q)::int * trim(part.p)::numeric)
                   FROM staging.flat_sales AS f
                  CROSS JOIN LATERAL unnest(string_to_array(f.unit_price, ';'), string_to_array(f.quantity, ';')) AS part(p, q)
                  WHERE f.org_id = $1)::text AS flat`,
        [DEMO_ORG_ID],
      ),
    );
    expect(rows[0]?.normalized).toBe(rows[0]?.flat);
  });

  it("give each customer one city, and each category one spelling", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ city: string; ink: string[] }>(
        `SELECT (SELECT city FROM customers WHERE org_id = $1 AND email = 'orders@harborcafe.example') AS city,
                (SELECT array_agg(name) FROM categories WHERE org_id = $1 AND name ILIKE 'ink%') AS ink`,
        [DEMO_ORG_ID],
      ),
    );
    expect(rows[0]).toEqual({ city: "Lahore", ink: ["Ink & Toner"] });
  });

  it("keep the price each order paid, even after the list price changed", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ paid: string[]; list_price: string }>(
        `SELECT array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS paid, p.list_price::text AS list_price
           FROM order_items AS i
           JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE i.org_id = $1 AND p.name = 'A4 Copy Paper (500 sheets)'
          GROUP BY p.list_price`,
        [DEMO_ORG_ID],
      ),
    );
    expect(rows[0]).toEqual({ paid: ["5.50", "6.00"], list_price: "6.00" });
  });

  it("no longer lose a customer or product when their only order is deleted", async () => {
    const left = await inRollback(async (db) => {
      await db.query(
        `DELETE FROM orders WHERE org_id = $1 AND customer_id =
           (SELECT customer_id FROM customers WHERE org_id = $1 AND email = 'supplies@riversideclinic.example')`,
        [DEMO_ORG_ID],
      );
      const { rows } = await db.query<{ customers: number; products: number; lines: number }>(
        `SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1 AND email = 'supplies@riversideclinic.example') AS customers,
                (SELECT count(*)::int FROM products  WHERE org_id = $1 AND name = 'Hand Soap (5 L)') AS products,
                (SELECT count(*)::int FROM order_items AS i JOIN products AS p USING (org_id, product_id)
                  WHERE i.org_id = $1 AND p.name = 'Hand Soap (5 L)') AS lines`,
        [DEMO_ORG_ID],
      );
      return rows[0];
    });
    // The order and its lines are gone (ON DELETE CASCADE); the facts are not.
    expect(left).toEqual({ customers: 1, products: 1, lines: 0 });
  });

  it("refuse a customer added twice, a zero quantity and an empty name", async () => {
    const duplicate = await inRollback((db) =>
      postgresErrorCode(
        db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Harbor Again', 'orders@harborcafe.example', 'Lahore')`, [
          DEMO_ORG_ID,
        ]),
      ),
    );
    const zeroQuantity = await inRollback((db) =>
      postgresErrorCode(db.query(`UPDATE order_items SET quantity = 0 WHERE org_id = $1`, [DEMO_ORG_ID])),
    );
    const emptyName = await inRollback((db) =>
      postgresErrorCode(db.query(`UPDATE products SET name = '  ' WHERE org_id = $1`, [DEMO_ORG_ID])),
    );
    // 23505 unique_violation, 23514 check_violation.
    expect([duplicate, zeroQuantity, emptyName]).toEqual(["23505", "23514", "23514"]);
  });

  it("refuse an order that points at another company's customer", async () => {
    const code = await inRollback(async (db) => {
      const { rows } = await db.query<{ customer_id: number }>(
        `SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1`,
        [DEMO_ORG_ID],
      );
      // Company org_other tries to use the demo company's customer ID. The
      // foreign key is (org_id, customer_id), so the pair (org_other, that ID)
      // must exist in customers, and it doesn't.
      return postgresErrorCode(
        db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('org_other', 'SO-1', $1, '2026-12-01')`, [
          rows[0]!.customer_id,
        ]),
      );
    });
    expect(code).toBe("23503"); // foreign_key_violation
  });
});

describe("copying the demo data into a company (the seed script)", () => {
  it("gives the company its own copy, with every key inside the company, and is safe to run twice", async () => {
    const orgId = `org_test_${crypto.randomUUID()}`;
    const result = await withOwnerDb(async (db) => {
      const first = await copyDemoCompany(db, orgId);
      const second = await copyDemoCompany(db, orgId);
      const { rows } = await db.query<{ revenue: string; demo: string; shared_ids: number }>(
        `SELECT (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = $1)::text AS revenue,
                (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = $2)::text AS demo,
                (SELECT count(*)::int FROM orders AS mine JOIN orders AS demo
                    ON demo.org_id = $2 AND demo.order_id = mine.order_id
                  WHERE mine.org_id = $1) AS shared_ids`,
        [orgId, DEMO_ORG_ID],
      );
      return { first, second, totals: rows[0] };
    });
    expect(result.first).toEqual({ flat_sales: 279, categories: 5, customers: 12, products: 14, orders: 139, order_items: 283 });
    expect(result.second).toEqual({ flat_sales: 0, categories: 0, customers: 0, products: 0, orders: 0, order_items: 0 });
    expect(result.totals?.revenue).toBe(result.totals?.demo);
    // New rows get new IDs: no order ID is shared with the demo company.
    expect(result.totals?.shared_ids).toBe(0);
  });

  it("refuses to copy the demo company into itself", async () => {
    await expect(withOwnerDb((db) => copyDemoCompany(db, DEMO_ORG_ID))).rejects.toThrow(/your own company/);
  });
});

describe("step 5's read-only role (step 6's Worker uses stockroom_app instead)", () => {
  // has_table_privilege asks Postgres what a role may do, without switching
  // to it (switching needs a membership the migration user may not have).
  // All the checks go over one connection: one per check made this test slow
  // enough to time out far from Neon's region.
  const privileges = async (checks: [privilege: string, table: string][]) => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ privilege: string; table_name: string; ok: boolean }>(
        `SELECT c.privilege, c.table_name, has_table_privilege('stockroom_read', c.table_name, c.privilege) AS ok
           FROM unnest($1::text[], $2::text[]) AS c(privilege, table_name)`,
        [checks.map(([p]) => p), checks.map(([, t]) => t)],
      ),
    );
    return rows.map((r) => `${r.privilege} ${r.table_name}: ${r.ok}`);
  };

  it("can read the five sales tables and the spreadsheet", async () => {
    const tables = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"];
    expect(await privileges(tables.map((t) => ["SELECT", t]))).toEqual(tables.map((t) => `SELECT ${t}: true`));
  });

  it("can't change anything, or read the migration record", async () => {
    const checks: [string, string][] = [];
    for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
      for (const table of ["customers", "orders", "order_items", "staging.flat_sales"]) checks.push([privilege, table]);
    }
    checks.push(["SELECT", "schema_migrations"], ["SELECT", "staging.sales_lines_1nf"]);
    expect(await privileges(checks)).toEqual(checks.map(([p, t]) => `${p} ${t}: false`));
  });
});
