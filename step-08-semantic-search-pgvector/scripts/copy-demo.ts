// Copies the demo company's sales (org_demo), and its old spreadsheet,
// into another company, so a real signed-in account has data to ask about. Used by
// scripts/seed-my-company.ts and by the tests.
//
// It copies by meaning, not by ID: categories by name, customers by email,
// products by name, orders by order number. The new company's rows get IDs
// of their own, and every foreign key stays inside the new company.
// Running it twice changes nothing the second time (ON CONFLICT DO NOTHING).
//
// Under row-level security (migration 0008) a statement sees only the
// company set for the transaction, so it can't read the demo company and
// write yours in one INSERT ... SELECT. It works in two halves, in ONE
// transaction: with the company set to org_demo, read the demo data as one
// JSON snapshot; then set the company to yours and insert from the snapshot.
// Each statement touches one company only, as the policies require.

import { setTenant } from "./tenant.ts";

export const DEMO_ORG_ID = "org_demo";

type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>;
};

export async function copyDemoCompany(db: Queryable, orgId: string): Promise<Record<string, number>> {
  if (!orgId || orgId === DEMO_ORG_ID) throw new Error("Give the ID of your own company, not the demo company");

  // $1 is the JSON snapshot in every step. The company is the one set for
  // the transaction (current_setting), so rows can only be written as it.
  const ME = "current_setting('app.tenant_id', true)";
  const steps: [string, string][] = [
    [
      // The old spreadsheet too, so compare_designs has something to compare.
      "flat_sales",
      `INSERT INTO staging.flat_sales
         (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       SELECT ${ME}, row_no, order_no, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity
         FROM jsonb_populate_recordset(NULL::staging.flat_sales, $1::jsonb -> 'flat_sales')
       ON CONFLICT (org_id, row_no) DO NOTHING`,
    ],
    [
      "categories",
      `INSERT INTO categories (org_id, name)
       SELECT ${ME}, c.name FROM jsonb_to_recordset($1::jsonb -> 'categories') AS c(name text)
       ON CONFLICT (org_id, name) DO NOTHING`,
    ],
    [
      "customers",
      `INSERT INTO customers (org_id, name, email, city)
       SELECT ${ME}, c.name, c.email, c.city FROM jsonb_to_recordset($1::jsonb -> 'customers') AS c(name text, email text, city text)
       ON CONFLICT (org_id, email) DO NOTHING`,
    ],
    [
      "products",
      `INSERT INTO products (org_id, category_id, name, list_price, description)
       SELECT ${ME}, mine.category_id, p.name, p.list_price, p.description
         FROM jsonb_to_recordset($1::jsonb -> 'products') AS p(name text, category text, list_price numeric, description text)
         JOIN categories AS mine ON mine.org_id = ${ME} AND mine.name = p.category
       ON CONFLICT (org_id, name) DO NOTHING`,
    ],
    [
      "orders",
      `INSERT INTO orders (org_id, order_no, customer_id, order_date)
       SELECT ${ME}, o.order_no, mine.customer_id, o.order_date
         FROM jsonb_to_recordset($1::jsonb -> 'orders') AS o(order_no text, customer_email text, order_date date)
         JOIN customers AS mine ON mine.org_id = ${ME} AND mine.email = o.customer_email
        ORDER BY o.order_date, o.order_no
       ON CONFLICT (org_id, order_no) DO NOTHING`,
    ],
    [
      "order_items",
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT ${ME}, my_order.order_id, my_product.product_id, i.quantity, i.unit_price
         FROM jsonb_to_recordset($1::jsonb -> 'order_items') AS i(order_no text, product text, quantity int, unit_price numeric)
         JOIN orders   AS my_order   ON my_order.org_id = ${ME} AND my_order.order_no = i.order_no
         JOIN products AS my_product ON my_product.org_id = ${ME} AND my_product.name = i.product
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
    ],
  ];

  const added: Record<string, number> = {};
  await db.query("BEGIN");
  try {
    // 1. Read the demo company, as the demo company.
    await setTenant(db, DEMO_ORG_ID);
    const snapshot = await db.query(
      `SELECT jsonb_build_object(
         'flat_sales', (SELECT coalesce(jsonb_agg(to_jsonb(f) - 'org_id'), '[]') FROM staging.flat_sales AS f WHERE f.org_id = $1),
         'categories', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', name)), '[]') FROM categories WHERE org_id = $1),
         'customers',  (SELECT coalesce(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'city', city)), '[]') FROM customers WHERE org_id = $1),
         'products',   (SELECT coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'category', c.name, 'list_price', p.list_price,
                                                       'description', p.description)), '[]')
                          FROM products AS p JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
                         WHERE p.org_id = $1),
         'orders',     (SELECT coalesce(jsonb_agg(jsonb_build_object('order_no', o.order_no, 'customer_email', cu.email, 'order_date', o.order_date)), '[]')
                          FROM orders AS o JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
                         WHERE o.org_id = $1),
         'order_items', (SELECT coalesce(jsonb_agg(jsonb_build_object('order_no', o.order_no, 'product', p.name,
                                                                      'quantity', i.quantity, 'unit_price', i.unit_price)), '[]')
                          FROM order_items AS i
                          JOIN orders   AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
                          JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
                         WHERE i.org_id = $1)
       ) AS snapshot`,
      // The company filter in the SQL too, not only the policy: on Neon the
      // owner has BYPASSRLS, and then this WHERE is all that keeps other
      // companies' rows out of the copy (the "query check" in NOTES.md).
      [DEMO_ORG_ID],
    );
    const demo = JSON.stringify(snapshot.rows[0]!.snapshot);

    // 2. Write your company, as your company.
    await setTenant(db, orgId);
    for (const [table, sql] of steps) {
      const result = await db.query(sql, [demo]);
      added[table] = result.rowCount ?? 0;
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return added;
}
