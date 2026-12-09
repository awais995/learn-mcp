// Copies the demo company's sales (org_demo), and its old spreadsheet,
// into another company, so a real signed-in account has data to ask about. Used by
// scripts/seed-my-company.ts and by the tests.
//
// It copies by meaning, not by ID: categories by name, customers by email,
// products by name, orders by order number. The new company's rows get IDs
// of their own, and every foreign key stays inside the new company.
// Running it twice changes nothing the second time (ON CONFLICT DO NOTHING).

export const DEMO_ORG_ID = "org_demo";

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null }> };

export async function copyDemoCompany(db: Queryable, orgId: string): Promise<Record<string, number>> {
  if (!orgId || orgId === DEMO_ORG_ID) throw new Error("Give the ID of your own company, not the demo company");
  const steps: [string, string][] = [
    [
      // The old spreadsheet too, so compare_designs has something to compare.
      "flat_sales",
      `INSERT INTO staging.flat_sales
         (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       SELECT $2, row_no, order_no, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity
         FROM staging.flat_sales WHERE org_id = $1
       ON CONFLICT (org_id, row_no) DO NOTHING`,
    ],
    [
      "categories",
      `INSERT INTO categories (org_id, name)
       SELECT $2, name FROM categories WHERE org_id = $1
       ON CONFLICT (org_id, name) DO NOTHING`,
    ],
    [
      "customers",
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $2, name, email, city FROM customers WHERE org_id = $1
       ON CONFLICT (org_id, email) DO NOTHING`,
    ],
    [
      "products",
      `INSERT INTO products (org_id, category_id, name, list_price)
       SELECT $2, mine.category_id, p.name, p.list_price
         FROM products AS p
         JOIN categories AS demo ON demo.org_id = p.org_id AND demo.category_id = p.category_id
         JOIN categories AS mine ON mine.org_id = $2 AND mine.name = demo.name
        WHERE p.org_id = $1
       ON CONFLICT (org_id, name) DO NOTHING`,
    ],
    [
      "orders",
      `INSERT INTO orders (org_id, order_no, customer_id, order_date)
       SELECT $2, o.order_no, mine.customer_id, o.order_date
         FROM orders AS o
         JOIN customers AS demo ON demo.org_id = o.org_id AND demo.customer_id = o.customer_id
         JOIN customers AS mine ON mine.org_id = $2 AND mine.email = demo.email
        WHERE o.org_id = $1
        ORDER BY o.order_date, o.order_no
       ON CONFLICT (org_id, order_no) DO NOTHING`,
    ],
    [
      "order_items",
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $2, my_order.order_id, my_product.product_id, i.quantity, i.unit_price
         FROM order_items AS i
         JOIN orders   AS demo_order   ON demo_order.org_id = i.org_id AND demo_order.order_id = i.order_id
         JOIN products AS demo_product ON demo_product.org_id = i.org_id AND demo_product.product_id = i.product_id
         JOIN orders   AS my_order     ON my_order.org_id = $2 AND my_order.order_no = demo_order.order_no
         JOIN products AS my_product   ON my_product.org_id = $2 AND my_product.name = demo_product.name
        WHERE i.org_id = $1
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
    ],
  ];
  const added: Record<string, number> = {};
  await db.query("BEGIN");
  try {
    for (const [table, sql] of steps) {
      const result = await db.query(sql, [DEMO_ORG_ID, orgId]);
      added[table] = result.rowCount ?? 0;
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  return added;
}
