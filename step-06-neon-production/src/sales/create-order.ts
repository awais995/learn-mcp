import type { Db } from "../db/client";

// Creates one order and its lines for the caller's company, inside a
// transaction the caller of this function opened (forTenant): if any
// step fails, nothing is saved.
//
// The company and user come from the verified token, never from input.
// Customers and products are looked up by email and name within the company
// only, so an order can never point at another company's rows (and the
// composite foreign keys from step 5 would refuse it anyway).
//
// unit_price is copied from the product's current list_price, as designed in
// step 5: the order keeps the price it was sold at, even when the list price
// changes later. The model never sends a price.

export type NewOrder = {
  customerEmail: string;
  orderDate: string;
  items: { product: string; quantity: number }[];
};

export type CreatedOrder = {
  order_no: string;
  order_date: string;
  customer: string;
  items: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
};

// A problem with the request the model can fix (an unknown customer or
// product). The message says what to do next.
export class OrderInputError extends Error {}

export async function createOrder(db: Db, orgId: string, userId: string, order: NewOrder): Promise<CreatedOrder> {
  // 1. The customer, by email, in this company.
  const customer = await db.query<{ customer_id: number; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(email) = lower($2)",
    [orgId, order.customerEmail],
  );
  if (customer.rowCount === 0) {
    throw new OrderInputError(
      `No customer with the email ${order.customerEmail} in this company. Ask the user for the right email, or use list_orders to see customers' names; this tool can't add new customers.`,
    );
  }

  // 2. The products, by name (case doesn't matter), with today's list price.
  //    The price copied is the one read here, at the moment of ordering.
  //    (Locking the rows with FOR SHARE would need UPDATE rights on
  //    products, which the connector role deliberately doesn't have; only
  //    the owner's scripts change prices.)
  const names = order.items.map((i) => i.product);
  const products = await db.query<{ product_id: number; name: string; list_price: string }>(
    `SELECT product_id, name, list_price::text AS list_price
       FROM products
      WHERE org_id = $1 AND lower(name) = ANY (SELECT lower(n) FROM unnest($2::text[]) AS n)`,
    [orgId, names],
  );
  const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
  const missing = names.filter((n) => !byName.has(n.toLowerCase()));
  if (missing.length > 0) {
    const catalogue = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 50", [orgId]);
    throw new OrderInputError(
      `No product named ${missing.map((n) => `"${n}"`).join(", ")} in this company. Use one of these exact names: ${catalogue.rows.map((r) => r.name).join("; ")}.`,
    );
  }

  // 3. The next order number, SO-1001 style. The advisory lock lasts until
  //    this transaction ends and is per company, so two orders created at the
  //    same moment wait for each other instead of taking the same number.
  //    UNIQUE (org_id, order_no) from step 5 is the backstop.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('stockroom:order_no:' || $1, 0))", [orgId]);
  const next = await db.query<{ order_no: string }>(
    `SELECT 'SO-' || (coalesce(max(substring(order_no FROM '^SO-([0-9]+)$')::int), 1000) + 1) AS order_no
       FROM orders WHERE org_id = $1`,
    [orgId],
  );
  const orderNo = next.rows[0]!.order_no;

  // 4. The order, then its lines with the copied price.
  const inserted = await db.query<{ order_id: number }>(
    `INSERT INTO orders (org_id, order_no, customer_id, order_date, created_by)
     VALUES ($1, $2, $3, $4::date, $5)
     RETURNING order_id`,
    [orgId, orderNo, customer.rows[0]!.customer_id, order.orderDate, userId],
  );
  const orderId = inserted.rows[0]!.order_id;

  const lines = order.items.map((item) => {
    const product = byName.get(item.product.toLowerCase())!;
    return { productId: product.product_id, product: product.name, quantity: item.quantity, unitPrice: product.list_price };
  });
  await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, l.product_id, l.quantity, l.unit_price
       FROM unnest($3::int[], $4::int[], $5::numeric[]) AS l(product_id, quantity, unit_price)`,
    [orgId, orderId, lines.map((l) => l.productId), lines.map((l) => l.quantity), lines.map((l) => l.unitPrice)],
  );

  // Money in cents, so 3 x 7.25 is 21.75 and not 21.749999.
  const items = lines.map((l) => {
    const cents = Math.round(Number(l.unitPrice) * 100);
    return { product: l.product, quantity: l.quantity, unit_price: cents / 100, line_total: (cents * l.quantity) / 100 };
  });
  const totalCents = items.reduce((sum, i) => sum + Math.round(i.line_total * 100), 0);
  return { order_no: orderNo, order_date: order.orderDate, customer: customer.rows[0]!.name, items, total: totalCents / 100 };
}
