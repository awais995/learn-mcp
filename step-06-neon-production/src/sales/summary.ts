import type { Db } from "../db/client";
import { ORDER_LINES, type Period } from "./lines";

// Sales totals for a period, grouped by month, product or customer, plus the
// totals for the whole period. Built on the same ORDER_LINES as
// answer_business_question, so "revenue" means the same thing in both tools.

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export type SummaryRow = {
  group: string;
  detail: string | null;
  orders: number;
  units: number;
  revenue: number;
  share_of_revenue: number;
};

export type Totals = { orders: number; units: number; revenue: number; groups: number };

// $1 org, $2 from, $3 to (ORDER_LINES), $4 limit. One fixed query per
// grouping: the model picks a name, never a column or SQL.
// Months run oldest first, so a page reads as a timeline; products and
// customers run best first. Ties break on the name, so pages are stable.
const BY: Record<GroupBy, string> = {
  month: `
    SELECT to_char(date_trunc('month', l.order_date), 'YYYY-MM') AS "group", NULL::text AS detail,
           count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units,
           round(sum(l.line_total), 2)::float8 AS revenue
      FROM (${ORDER_LINES}) AS l
     GROUP BY 1
     ORDER BY 1
     LIMIT $4`,
  product: `
    SELECT p.name AS "group", c.name AS detail,
           count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units,
           round(sum(l.line_total), 2)::float8 AS revenue
      FROM (${ORDER_LINES}) AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
     GROUP BY p.name, c.name
     ORDER BY revenue DESC, p.name
     LIMIT $4`,
  customer: `
    SELECT cu.name AS "group", cu.city AS detail,
           count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units,
           round(sum(l.line_total), 2)::float8 AS revenue
      FROM (${ORDER_LINES}) AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
     GROUP BY cu.name, cu.city
     ORDER BY revenue DESC, cu.name
     LIMIT $4`,
};

// How many groups there are in all, so the answer can say "12 of 14".
const GROUP_KEY: Record<GroupBy, string> = {
  month: "date_trunc('month', l.order_date)",
  product: "l.product_id",
  customer: "l.customer_id",
};

function totalsSql(groupBy: GroupBy): string {
  return `
    SELECT count(DISTINCT l.order_id)::int AS orders,
           coalesce(sum(l.quantity), 0)::int AS units,
           coalesce(round(sum(l.line_total), 2), 0)::float8 AS revenue,
           count(DISTINCT ${GROUP_KEY[groupBy]})::int AS groups
      FROM (${ORDER_LINES}) AS l`;
}

export async function salesSummary(db: Db, orgId: string, groupBy: GroupBy, period: Period, limit: number) {
  const params = [orgId, period.from ?? null, period.to ?? null];
  const totals = (await db.query<Totals>(totalsSql(groupBy), params)).rows[0]!;
  const { rows } = await db.query<Omit<SummaryRow, "share_of_revenue">>(BY[groupBy], [...params, limit]);
  const share = (revenue: number) => (totals.revenue > 0 ? Math.round((revenue / totals.revenue) * 1000) / 10 : 0);
  return {
    rows: rows.map((r) => ({ ...r, share_of_revenue: share(r.revenue) })),
    totals,
    truncated: totals.groups > rows.length,
  };
}
