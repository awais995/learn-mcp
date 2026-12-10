import { copyDemoCompany } from "../scripts/copy-demo";
import { connect } from "./oauth";
import { withOwnerDb } from "./owner-db";

// Two real companies, signed in through the real OAuth flow. Both get the
// demo sales (139 orders, $7,273.40). Company B also gets rows that exist
// nowhere else, all with "Zeta" in them, so a test can tell at a glance
// whether anything of B's reached A: search A's answers for /zeta/i.
export const B_MARKER = /zeta/i;
export const B_CUSTOMER_EMAIL = "orders@zeta-secret.example";
export const B_PRODUCT = "Zeta Secret Widget";

export type Company = { orgId: string; userId: string; token: string };

export async function twoCompanies(): Promise<{ a: Company; b: Company }> {
  const [ca, cb] = [await connect("Company A", `a-${crypto.randomUUID()}@example.com`), await connect("Company B", `b-${crypto.randomUUID()}@example.com`)];
  const a = { orgId: String(ca.claims.org_id), userId: String(ca.claims.sub), token: ca.accessToken };
  const b = { orgId: String(cb.claims.org_id), userId: String(cb.claims.sub), token: cb.accessToken };
  await withOwnerDb((db) => copyDemoCompany(db, a.orgId));
  await withOwnerDb((db) => copyDemoCompany(db, b.orgId));
  // B's own rows, written as B (the owner's scripts set the company too).
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Zeta Secret Supplies')", [b.orgId]);
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Zeta Secret Ltd', $2, 'Zetaville')", [b.orgId, B_CUSTOMER_EMAIL]);
    await db.query(
      `INSERT INTO products (org_id, category_id, name, list_price)
       SELECT $1, category_id, $2, 999.99 FROM categories WHERE org_id = $1 AND name = 'Zeta Secret Supplies'`,
      [b.orgId, B_PRODUCT],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_no, customer_id, order_date)
       SELECT $1, 'ZETA-1', customer_id, '2026-06-15' FROM customers WHERE org_id = $1 AND email = $2`,
      [b.orgId, B_CUSTOMER_EMAIL],
    );
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, o.order_id, p.product_id, 7, 999.99 FROM orders o, products p
        WHERE o.org_id = $1 AND o.order_no = 'ZETA-1' AND p.org_id = $1 AND p.name = $2`,
      [b.orgId, B_PRODUCT],
    );
    await db.query(
      `INSERT INTO staging.flat_sales (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
                                       product_name, product_category, unit_price, quantity)
       VALUES ($1, 9999, 'ZETA-1', '2026-06-15', 'Zeta Secret Ltd', $2, 'Zetaville', $3, 'Zeta Secret Supplies', '999.99', '7')`,
      [b.orgId, B_CUSTOMER_EMAIL, B_PRODUCT],
    );
    await db.query("COMMIT");
  });
  return { a, b };
}
