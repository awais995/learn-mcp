import { z } from "zod";
import type { Db } from "../db/client";

// One page of a company's orders, newest first, with optional filters.
//
// Paging uses a keyset cursor, not OFFSET. The cursor remembers the last
// order shown (its date and id), and the next page starts strictly after it
// in the same order: (order_date, order_id) < (last date, last id). With
// OFFSET, an order created between two pages would push every later order
// down by one, and the model would see one order twice; with a keyset, a
// page always continues where the last one stopped. It is also fast on a
// large table, because Postgres doesn't count past the skipped rows.

export type OrderFilters = { from?: string; to?: string; customer?: string; product?: string };

export type OrderSummary = {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  items: number;
  units: number;
  total: number;
};

// What a cursor holds. It is opaque to the model (base64url JSON), and it
// carries the filters it was made for, so a cursor from one search can't be
// replayed against another and silently skip or repeat orders. It also
// records the company and user it was made for (step 7), so a cursor that
// crosses to another company or person is refused with a clear message.
// It isn't signed: editing it can only move where the page starts, inside
// the caller's own company, because the query and row-level security limit
// every row to the company in the verified token, never the cursor's.
const CursorData = z.strictObject({
  v: z.literal(1),
  org: z.string().min(1),
  user: z.string().min(1),
  date: z.iso.date(),
  id: z.number().int().positive(),
  filters: z.strictObject({
    from: z.string().optional(),
    to: z.string().optional(),
    customer: z.string().optional(),
    product: z.string().optional(),
  }),
});
type CursorData = z.infer<typeof CursorData>;

export class InvalidCursorError extends Error {}

export function encodeCursor(data: CursorData): string {
  return btoa(JSON.stringify(data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Whose list this is: from the tenant context, never from tool input.
export type CursorOwner = { orgId: string; userId: string };

export function decodeCursor(cursor: string, filters: OrderFilters, owner: CursorOwner): CursorData {
  let data: CursorData;
  try {
    const json = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    data = CursorData.parse(JSON.parse(json));
  } catch {
    throw new InvalidCursorError("This cursor isn't one list_orders made.");
  }
  if (data.org !== owner.orgId || data.user !== owner.userId) {
    throw new InvalidCursorError("This cursor was made for another company or user.");
  }
  if (!sameFilters(data.filters, filters)) {
    throw new InvalidCursorError("This cursor belongs to a list with different filters.");
  }
  return data;
}

function sameFilters(a: OrderFilters, b: OrderFilters): boolean {
  return a.from === b.from && a.to === b.to && a.customer === b.customer && a.product === b.product;
}

// The filters are matched with ILIKE '%text%'. Escape the characters that
// mean something to LIKE, so "100%" finds a literal 100%, not everything.
function containsPattern(text: string | undefined): string | null {
  return text === undefined ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const LIST_ORDERS = `
  SELECT o.order_id, o.order_no, o.order_date::text AS order_date, cu.name AS customer, cu.city,
         count(*)::int AS items,
         sum(i.quantity)::int AS units,
         round(sum(i.quantity * i.unit_price), 2)::float8 AS total
    FROM orders AS o
    JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
   WHERE o.org_id = $1
     AND ($2::date IS NULL OR o.order_date >= $2::date)
     AND ($3::date IS NULL OR o.order_date <= $3::date)
     AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
     AND ($5::text IS NULL OR EXISTS (
           SELECT 1 FROM order_items AS fi
             JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
            WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5))
     AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
   GROUP BY o.order_id, o.order_no, o.order_date, cu.name, cu.city
   ORDER BY o.order_date DESC, o.order_id DESC
   LIMIT $8`;

export async function listOrders(
  db: Db,
  owner: CursorOwner,
  filters: OrderFilters,
  cursor: string | undefined,
  limit: number,
): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const after = cursor === undefined ? undefined : decodeCursor(cursor, filters, owner);
  // One row more than the page, to know whether there is a next page.
  const { rows } = await db.query<OrderSummary & { order_id: number }>(LIST_ORDERS, [
    owner.orgId,
    filters.from ?? null,
    filters.to ?? null,
    containsPattern(filters.customer),
    containsPattern(filters.product),
    after?.date ?? null,
    after?.id ?? null,
    limit + 1,
  ]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last ? encodeCursor({ v: 1, org: owner.orgId, user: owner.userId, date: last.order_date, id: last.order_id, filters }) : null;
  // The internal order_id stays out of the answer: order_no is what people use.
  return { orders: page.map(({ order_id: _, ...order }) => order), nextCursor };
}
