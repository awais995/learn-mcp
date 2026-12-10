import type { Db } from "../db/client";

// compare_designs: ask the same question of the old flat spreadsheet
// (staging.flat_sales) and of the normalized tables, and show where the
// answers differ and why. Both queries are fixed SQL, scoped to the caller's
// company ($1), like every other query in this server.

export const COMPARISON_NAMES = ["revenue_total", "revenue_by_category", "customer_cities", "top_customers"] as const;
export type ComparisonName = (typeof COMPARISON_NAMES)[number];

// A spreadsheet user can only total the rows that hold one number per cell.
// The rows with two products in a cell ("1; 3") can't be added up, so the
// flat queries count them separately instead of guessing.
const READABLE = `quantity ~ '^\\d+$' AND unit_price ~ '^\\d+(\\.\\d+)?$'`;

type Comparison = {
  description: string;
  key: string;
  value: string;
  flatSql: string;
  normalizedSql: string;
  why: string;
};

const NORMALIZED_LINES = `
  FROM order_items AS i
  JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
 WHERE i.org_id = $1`;

const COMPARISONS: Record<ComparisonName, Comparison> = {
  revenue_total: {
    description: "Total revenue for the year.",
    key: "measure",
    value: "revenue",
    flatSql: `SELECT 'total revenue' AS measure, round(coalesce(sum(quantity::int * unit_price::numeric), 0), 2)::float8 AS revenue
                FROM staging.flat_sales WHERE org_id = $1 AND ${READABLE}`,
    normalizedSql: `SELECT 'total revenue' AS measure, round(coalesce(sum(i.quantity * i.unit_price), 0), 2)::float8 AS revenue ${NORMALIZED_LINES}`,
    why: "Rows with two products in one cell break first normal form: \"1; 3\" isn't a number, so the spreadsheet total leaves those rows out. After 1NF each product has its own row and every sale counts.",
  },
  revenue_by_category: {
    description: "Revenue for each product category.",
    key: "category",
    value: "revenue",
    flatSql: `SELECT product_category AS category, round(sum(quantity::int * unit_price::numeric), 2)::float8 AS revenue
                FROM staging.flat_sales WHERE org_id = $1 AND ${READABLE}
               GROUP BY product_category ORDER BY category`,
    normalizedSql: `SELECT c.name AS category, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue ${NORMALIZED_LINES}
                     GROUP BY c.name ORDER BY category`,
    why: "The spreadsheet types the category on every row, so \"Ink & Toner\" also appears as \"Ink and Toner\" and splits into two categories (an update anomaly). The normalized design stores each category once, in categories, and products point to it.",
  },
  customer_cities: {
    description: "Each customer's city.",
    key: "customer",
    value: "city",
    flatSql: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS city
                FROM staging.flat_sales WHERE org_id = $1
               GROUP BY customer_name ORDER BY customer`,
    normalizedSql: `SELECT name AS customer, city FROM customers WHERE org_id = $1 ORDER BY customer`,
    why: "The spreadsheet repeats the city on every order line, so when a customer moved only some rows were updated and the customer has two cities (an update anomaly, a 3NF problem: the city depends on the customer, not the order). The normalized design stores the city once, on customers.",
  },
  top_customers: {
    description: "Revenue per customer, highest first.",
    key: "customer",
    value: "revenue",
    flatSql: `SELECT customer_name AS customer, round(sum(quantity::int * unit_price::numeric), 2)::float8 AS revenue
                FROM staging.flat_sales WHERE org_id = $1 AND ${READABLE}
               GROUP BY customer_name ORDER BY revenue DESC, customer`,
    normalizedSql: `SELECT cu.name AS customer, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue ${NORMALIZED_LINES}
                     GROUP BY cu.name ORDER BY revenue DESC, customer`,
    why: "Customers who had two products typed into one cell look smaller in the spreadsheet, because those rows can't be added up (a 1NF problem). The normalized order_items table has one row per product, so every sale counts.",
  },
};

export function comparisonDescription(name: ComparisonName): string {
  return COMPARISONS[name].description;
}

type Value = string | number | null;
export type Difference = { key: string; flat: Value; normalized: Value };

export async function compareDesigns(db: Db, orgId: string, name: ComparisonName) {
  const c = COMPARISONS[name];
  const flat = await db.query<Record<string, Value>>(c.flatSql, [orgId]);
  const normalized = await db.query<Record<string, Value>>(c.normalizedSql, [orgId]);
  const counts = await db.query<{ rows: number; unreadable: number }>(
    `SELECT count(*)::int AS rows, count(*) FILTER (WHERE NOT (${READABLE}))::int AS unreadable
       FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );

  // Line the two answers up by key, and keep only the keys where they differ.
  const asMap = (rows: Record<string, Value>[]) => new Map(rows.map((r) => [String(r[c.key]), r[c.value] ?? null]));
  const flatMap = asMap(flat.rows);
  const normalizedMap = asMap(normalized.rows);
  const differences: Difference[] = [];
  for (const key of new Set([...flatMap.keys(), ...normalizedMap.keys()])) {
    const f = flatMap.get(key) ?? null;
    const n = normalizedMap.get(key) ?? null;
    if (f !== n) differences.push({ key, flat: f, normalized: n });
  }

  return {
    keyColumn: c.key,
    valueColumn: c.value,
    flat: flat.rows,
    normalized: normalized.rows,
    differences,
    flatRows: counts.rows[0]?.rows ?? 0,
    unreadableFlatRows: counts.rows[0]?.unreadable ?? 0,
    why: c.why,
  };
}
