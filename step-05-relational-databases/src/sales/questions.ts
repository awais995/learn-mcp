import type { Db } from "../db/client";

// The ten business questions the server can answer. Each is a fixed SQL query
// that we wrote and reviewed; the model only picks one by name and fills in
// typed parameters. It never writes SQL, so it can't read another company's
// rows, change data or run something expensive.
//
// Every query takes the same four parameters:
//   $1 org_id  the caller's company, from the verified token (never from input)
//   $2 from    first order date to include, or NULL for no lower bound
//   $3 to      last order date to include, or NULL for no upper bound
//   $4 limit   most rows to return
// and filters every table by org_id = $1, so a query can only see the
// caller's company.

// Lines of the caller's orders in the period. Most questions start here.
const LINES = `
  SELECT o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.unit_price,
         i.quantity * i.unit_price AS line_total
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
   WHERE o.org_id = $1
     AND ($2::date IS NULL OR o.order_date >= $2::date)
     AND ($3::date IS NULL OR o.order_date <= $3::date)`;

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "customer_order_counts",
  "inactive_customers",
  "price_changes",
  "unsold_products",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

type Question = { description: string; sql: string };

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    description: "Revenue and number of orders for each month, oldest first.",
    sql: `
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             round(sum(line_total), 2)::float8 AS revenue
        FROM (${LINES}) AS l
       GROUP BY 1 ORDER BY 1
       LIMIT $4`,
  },
  top_products: {
    description: "Best-selling products by revenue, with units sold.",
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(l.quantity)::int AS units_sold,
             round(sum(l.line_total), 2)::float8 AS revenue
        FROM (${LINES}) AS l
        JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
        JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
       GROUP BY p.name, c.name
       ORDER BY revenue DESC, product
       LIMIT $4`,
  },
  top_customers: {
    description: "Best customers by revenue, with their number of orders.",
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT l.order_id)::int AS orders,
             round(sum(l.line_total), 2)::float8 AS revenue
        FROM (${LINES}) AS l
        JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
       GROUP BY cu.name, cu.city
       ORDER BY revenue DESC, customer
       LIMIT $4`,
  },
  revenue_by_category: {
    description: "Revenue and units sold for each product category.",
    sql: `
      SELECT c.name AS category,
             sum(l.quantity)::int AS units_sold,
             round(sum(l.line_total), 2)::float8 AS revenue
        FROM (${LINES}) AS l
        JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
        JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
       GROUP BY c.name
       ORDER BY revenue DESC, category
       LIMIT $4`,
  },
  revenue_by_city: {
    description: "Revenue, customers and orders for each customer city.",
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT l.order_id)::int AS orders,
             round(sum(l.line_total), 2)::float8 AS revenue
        FROM (${LINES}) AS l
        JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
       GROUP BY cu.city
       ORDER BY revenue DESC, city
       LIMIT $4`,
  },
  average_order_value: {
    description: "Number of orders, total revenue and the average order value.",
    sql: `
      SELECT count(DISTINCT order_id)::int AS orders,
             coalesce(round(sum(line_total), 2), 0)::float8 AS revenue,
             coalesce(round(sum(line_total) / nullif(count(DISTINCT order_id), 0), 2), 0)::float8 AS average_order_value
        FROM (${LINES}) AS l
       LIMIT $4`,
  },
  customer_order_counts: {
    description: "How often each customer ordered: orders, first and last order date. Most orders first.",
    sql: `
      SELECT cu.name AS customer,
             count(DISTINCT l.order_id)::int AS orders,
             min(l.order_date)::text AS first_order,
             max(l.order_date)::text AS last_order
        FROM (${LINES}) AS l
        JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
       GROUP BY cu.name
       ORDER BY orders DESC, customer
       LIMIT $4`,
  },
  inactive_customers: {
    description:
      "Customers with no order in the 90 days before the end of the period (or before their company's latest order), quietest first.",
    sql: `
      WITH cutoff AS (
        SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
      )
      SELECT cu.name AS customer, cu.email,
             max(o.order_date)::text AS last_order,
             ((SELECT day FROM cutoff) - max(o.order_date))::int AS days_since_last_order
        FROM customers AS cu
        LEFT JOIN orders AS o
               ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
              AND o.order_date <= (SELECT day FROM cutoff)
              AND ($2::date IS NULL OR o.order_date >= $2::date)
       WHERE cu.org_id = $1
       GROUP BY cu.name, cu.email
      HAVING max(o.order_date) IS NULL OR max(o.order_date) < (SELECT day FROM cutoff) - 90
       ORDER BY max(o.order_date) NULLS FIRST, customer
       LIMIT $4`,
  },
  price_changes: {
    description:
      "Products sold at more than one price in the period: the lowest and highest price paid, and today's list price. Old orders keep the price they paid.",
    sql: `
      SELECT p.name AS product,
             min(l.unit_price)::float8 AS lowest_price_paid,
             max(l.unit_price)::float8 AS highest_price_paid,
             p.list_price::float8 AS list_price
        FROM (${LINES}) AS l
        JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
       GROUP BY p.name, p.list_price
      HAVING min(l.unit_price) <> max(l.unit_price)
       ORDER BY product
       LIMIT $4`,
  },
  unsold_products: {
    description: "Products in the catalogue with no sales in the period.",
    sql: `
      SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
        FROM products AS p
        JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM (${LINES}) AS l WHERE l.product_id = p.product_id)
       ORDER BY product
       LIMIT $4`,
  },
};

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

export type Period = { from?: string; to?: string };

// Asks for one row more than the limit, so we can tell the model when the
// answer was cut off. Without that, a model given 10 of 12 months reports the
// 10 as the whole year.
export async function answerQuestion(db: Db, orgId: string, name: QuestionName, period: Period, limit: number) {
  const { rows, fields } = await db.query<Row>(QUESTIONS[name].sql, [orgId, period.from ?? null, period.to ?? null, limit + 1]);
  return { columns: fields.map((f) => f.name), rows: rows.slice(0, limit), truncated: rows.length > limit };
}
