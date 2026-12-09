import type { Db } from "../db/client";

// What describe_schema returns: the five sales tables, read from Postgres's
// own catalog (so it is always what the database really has, not what a
// comment says), plus a one-line purpose we wrote for each and how many rows
// the caller's company has in it.

// The tables a tool may describe. Anything else in the database (the staging
// schema, schema_migrations) is not part of the sales model.
export const SALES_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;
type SalesTable = (typeof SALES_TABLES)[number];

const PURPOSE: Record<SalesTable, string> = {
  categories: "Product categories. One row per category, so each name is typed once.",
  customers: "The company's customers. One row per customer: name, email and city are stored once.",
  products: "The catalogue. One row per product, with its category and current list price.",
  orders: "One row per order: which customer, and when.",
  order_items:
    "One row per product in an order. unit_price is the price this order paid, copied on purpose so later price changes don't rewrite old orders.",
};

export type Column = { name: string; type: string; nullable: boolean };
export type ForeignKey = { columns: string[]; references: { table: string; columns: string[] } };
export type TableDescription = {
  table: string;
  purpose: string;
  columns: Column[];
  primaryKey: string[];
  uniqueKeys: string[][];
  foreignKeys: ForeignKey[];
  rowsInYourCompany: number;
};

export async function describeSchema(db: Db, orgId: string): Promise<TableDescription[]> {
  const tables = [...SALES_TABLES];

  const columns = await db.query<{ table: string; name: string; type: string; nullable: boolean }>(
    `SELECT c.relname AS table, a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable
       FROM pg_attribute AS a
       JOIN pg_class AS c ON c.oid = a.attrelid
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY ($1) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
    [tables],
  );

  // contype: p = primary key, u = unique, f = foreign key. conkey/confkey are
  // column numbers, turned into names in the same order.
  const constraints = await db.query<{ table: string; kind: string; columns: string[]; ref_table: string | null; ref_columns: string[] | null }>(
    `SELECT c.relname AS table, k.contype AS kind,
            array(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY AS u(num, pos)
                    JOIN pg_attribute AS a ON a.attrelid = k.conrelid AND a.attnum = u.num ORDER BY u.pos)::text[] AS columns,
            r.relname AS ref_table,
            CASE WHEN k.contype = 'f' THEN
              array(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY AS u(num, pos)
                      JOIN pg_attribute AS a ON a.attrelid = k.confrelid AND a.attnum = u.num ORDER BY u.pos)::text[]
            END AS ref_columns
       FROM pg_constraint AS k
       JOIN pg_class AS c ON c.oid = k.conrelid
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       LEFT JOIN pg_class AS r ON r.oid = k.confrelid
      WHERE n.nspname = 'public' AND c.relname = ANY ($1) AND k.contype IN ('p', 'u', 'f')
      ORDER BY c.relname, k.contype, k.conname`,
    [tables],
  );

  // One fixed query per table (table names can't be parameters, and these
  // come from our own list above, never from input).
  const counts = await db.query<Record<SalesTable, number>>(
    `SELECT ${tables.map((t) => `(SELECT count(*)::int FROM ${t} WHERE org_id = $1) AS ${t}`).join(", ")}`,
    [orgId],
  );

  return tables.map((table) => {
    const own = constraints.rows.filter((k) => k.table === table);
    return {
      table,
      purpose: PURPOSE[table],
      columns: columns.rows.filter((c) => c.table === table).map(({ name, type, nullable }) => ({ name, type, nullable })),
      primaryKey: own.find((k) => k.kind === "p")?.columns ?? [],
      uniqueKeys: own.filter((k) => k.kind === "u").map((k) => k.columns),
      foreignKeys: own
        .filter((k) => k.kind === "f")
        .map((k) => ({ columns: k.columns, references: { table: k.ref_table ?? "", columns: k.ref_columns ?? [] } })),
      rowsInYourCompany: counts.rows[0]?.[table] ?? 0,
    };
  });
}
