import { beforeAll, describe, expect, it } from "vitest";
import { sharedTenant } from "./tenancy/route";
import { forTenant, withDb } from "../src/db/client";
import { COMPARISON_NAMES } from "../src/sales/compare";
import { QUESTION_NAMES } from "../src/sales/questions";
import { GROUP_BY } from "../src/sales/summary";
import { callTool } from "./helpers";
import { withOwnerDb } from "./owner-db";
import { B_CUSTOMER_EMAIL, B_MARKER, B_PRODUCT, type Company, twoCompanies } from "./two-companies";

// The data matrix (book lesson 19.12): act as company A against every table
// and every tool, and find nothing of company B's. Every check also has a
// positive half (A does see its own 139 orders), because "A sees nothing at
// all" would pass the negative half too, and that is exactly what a query run
// outside forTenant looks like.
//
// The table checks run as stockroom_app through the Worker's own HYPERDRIVE
// binding: the role and the connection the deployed server uses.

let a: Company;
let b: Company;
beforeAll(async () => {
  ({ a, b } = await twoCompanies());
});

// The tables the connector may read (migration 0006).
const READABLE = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"];

// Throws after fn so the transaction rolls back: nothing a probe writes stays.
class RolledBack extends Error {}
async function probe<T>(orgId: string, fn: Parameters<typeof forTenant<T>>[1]): Promise<T> {
  let result: T | undefined;
  await forTenant(sharedTenant(orgId), async (db) => {
    result = await fn(db);
    throw new RolledBack();
  }).catch((error: unknown) => {
    if (!(error instanceof RolledBack)) throw error;
  });
  return result as T;
}

async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("the data matrix: every table, as company A", () => {
  it.each(READABLE)("%s: A reads only A's rows, and does read them", async (table) => {
    const { rows } = await forTenant(sharedTenant(a.orgId), (db) =>
      db.query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`),
    );
    // No WHERE in that query on purpose: only the policy decides.
    expect(rows.map((r) => r.org_id)).toEqual([a.orgId]);
    expect(rows[0]!.n).toBeGreaterThan(0);
  });

  it.each(READABLE)("%s: asking for B's rows by name finds none", async (table) => {
    const { rows } = await forTenant(sharedTenant(a.orgId), (db) =>
      db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [b.orgId]),
    );
    expect(rows[0]!.n).toBe(0);
  });

  it.each(READABLE)("%s: with no company set, nothing at all (fails closed)", async (table) => {
    const { rows } = await withDb((db) => db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`));
    expect(rows[0]!.n).toBe(0);
  });

  it("A can't write an order, or an order line, as B", async () => {
    const ids = await withOwnerDb((db) =>
      db.query<{ customer_id: number; order_id: number; product_id: number }>(
        `SELECT (SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1) AS customer_id,
                (SELECT order_id FROM orders WHERE org_id = $1 LIMIT 1) AS order_id,
                (SELECT product_id FROM products WHERE org_id = $1 AND name = $2) AS product_id`,
        [b.orgId, B_PRODUCT],
      ),
    );
    const { customer_id, order_id, product_id } = ids.rows[0]!;
    // 42501 here is "new row violates row-level security policy": WITH CHECK.
    expect(
      await errorCode(
        probe(a.orgId, (db) =>
          db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-1', $2, '2026-01-01')", [b.orgId, customer_id]),
        ),
      ),
    ).toBe("42501");
    expect(
      await errorCode(
        probe(a.orgId, (db) =>
          db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)", [b.orgId, order_id, product_id]),
        ),
      ),
    ).toBe("42501");
  });

  it("with no company set, nothing can be written either", async () => {
    const code = await errorCode(
      withDb((db) => db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-2', 1, '2026-01-01')", [a.orgId])),
    );
    expect(code).toBe("42501");
  });
});

describe("the data matrix: every tool, as company A", () => {
  // Every tool call A can make that reads data, with limits high enough to
  // return everything. Each answer must be a success and hold nothing of B's.
  const calls: [string, Record<string, unknown>][] = [
    ["describe_schema", {}],
    ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 25 }]),
    ...COMPARISON_NAMES.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
    ...GROUP_BY.map((group_by): [string, Record<string, unknown>] => ["get_sales_summary", { group_by, limit: 25 }]),
    ["list_orders", { customer: "zeta" }],
    ["list_orders", { product: "zeta" }],
  ];

  it.each(calls)("%s %j shows nothing of B's", async (name, args) => {
    const reply = await callTool(name, args, 1, a.token);
    expect(reply.result.isError).toBeFalsy();
    expect(JSON.stringify(reply.result)).not.toMatch(B_MARKER);
  });

  it("list_orders pages through A's 139 orders and nothing else", async () => {
    const numbers: string[] = [];
    let cursor: string | null = null;
    do {
      const reply: { result: { structuredContent: { orders: { order_no: string }[]; next_cursor: string | null } } } = await callTool(
        "list_orders",
        { limit: 50, ...(cursor ? { cursor } : {}) },
        1,
        a.token,
      );
      numbers.push(...reply.result.structuredContent.orders.map((o) => o.order_no));
      cursor = reply.result.structuredContent.next_cursor;
    } while (cursor);
    expect(numbers).toHaveLength(139);
    expect(numbers).not.toContain("ZETA-1");
  });

  it("get_sales_summary totals are A's alone", async () => {
    const reply = await callTool<{ totals: { orders: number; revenue: number } }>("get_sales_summary", { group_by: "month" }, 1, a.token);
    expect(reply.result.structuredContent.totals).toMatchObject({ orders: 139, revenue: 7273.4 });
  });

  it("create_order: B's customer is 'not found', word for word like a customer that doesn't exist", async () => {
    const item = [{ product: "Box File", quantity: 1 }];
    const theirs = await callTool("create_order", { customer_email: B_CUSTOMER_EMAIL, items: item }, 1, a.token);
    const nobody = await callTool("create_order", { customer_email: "nobody@nowhere.example", items: item }, 2, a.token);
    expect(theirs.result.isError).toBe(true);
    const text = (r: typeof theirs, email: string) => r.result.content[0]!.text.replace(email, "<email>");
    expect(text(theirs, B_CUSTOMER_EMAIL)).toBe(text(nobody, "nobody@nowhere.example"));
  });

  it("create_order: B's product is 'not found', word for word like a product that doesn't exist", async () => {
    const order = (product: string) => ({ customer_email: "accounts@greenleaf.example", items: [{ product, quantity: 1 }] });
    const theirs = await callTool("create_order", order(B_PRODUCT), 1, a.token);
    const nothing = await callTool("create_order", order("Unicorn Polish"), 2, a.token);
    expect(theirs.result.isError).toBe(true);
    const text = (r: typeof theirs, name: string) => r.result.content[0]!.text.replace(name, "<product>");
    expect(text(theirs, B_PRODUCT)).toBe(text(nothing, "Unicorn Polish"));
  });

  it("and B does see its own Zeta rows (so the marker is real)", async () => {
    const reply = await callTool<{ orders: { order_no: string }[] }>("list_orders", { customer: "zeta" }, 1, b.token);
    expect(reply.result.structuredContent.orders.map((o) => o.order_no)).toEqual(["ZETA-1"]);
  });
});

describe("the database itself (lesson 19.10)", () => {
  it("every table with an org_id has row-level security enabled AND forced, with the tenant policy", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ table_name: string; enabled: boolean; forced: boolean; using: string | null; check: string | null }>(
        `SELECT n.nspname || '.' || c.relname AS table_name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                p.qual AS using, p.with_check AS check
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
           LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
          WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
          ORDER BY 1`,
      ),
    );
    // The ten from step 6, tenants (0009), company_settings (0010), and
    // policy_documents and policy_passages (0011).
    expect(rows.length).toBe(14);
    const policy = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const row of rows) {
      expect({ table: row.table_name, enabled: row.enabled, forced: row.forced, using: row.using, check: row.check }).toEqual({
        table: row.table_name,
        enabled: true,
        forced: true,
        using: policy,
        check: policy,
      });
    }
  });

  it("no role may TRUNCATE a business table, the owner included", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ who: string; table_name: string }>(
        `SELECT r.rolname AS who, n.nspname || '.' || c.relname AS table_name
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ('stockroom_app', 'stockroom_read', current_user)) r
          WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging') AND c.relname <> 'schema_migrations'
            AND has_table_privilege(r.rolname, c.oid, 'TRUNCATE')`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("the connector can't reach a SECURITY DEFINER function, a view that isn't security_invoker, or a materialized view", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ kind: string; name: string }>(
        `SELECT 'security definer function' AS kind, p.oid::regprocedure::text AS name
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('public', 'staging') AND p.prosecdef
            AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')
         UNION ALL
         SELECT 'view without security_invoker', c.oid::regclass::text
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'v'
            AND NOT coalesce('security_invoker=true' = ANY (c.reloptions) OR 'security_invoker=on' = ANY (c.reloptions), false)
            AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
         UNION ALL
         SELECT 'materialized view', c.oid::regclass::text
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'm'
            AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
      ),
    );
    expect(rows).toEqual([]);
  });
});
