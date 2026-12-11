// The order lines of one company in a period: the base that
// answer_business_question, get_sales_summary and the totals all start from,
// written once so they can't disagree about what counts as a sale.
//
// Parameters (every query that embeds it passes them in this order):
//   $1 org_id  the caller's company, from the verified token (never from input)
//   $2 from    first order date to include, or NULL for no lower bound
//   $3 to      last order date to include, or NULL for no upper bound
export const ORDER_LINES = `
  SELECT o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.unit_price,
         i.quantity * i.unit_price AS line_total
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
   WHERE o.org_id = $1
     AND ($2::date IS NULL OR o.order_date >= $2::date)
     AND ($3::date IS NULL OR o.order_date <= $3::date)`;

export type Period = { from?: string; to?: string };
