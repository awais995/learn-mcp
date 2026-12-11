import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/copy-demo";
import { type Db, forTenant, withDb } from "../src/db/client";
import { sharedTenant } from "./tenancy/route";
import { withOwnerDb } from "./owner-db";

// The connector role (migration 0006) is the only login the Worker uses.
// These run through the Worker's own HYPERDRIVE binding (withDb), so they
// check the role the server really connects as, not a role we assume.

const orgId = `org_test_${crypto.randomUUID()}`;
beforeAll(async () => {
  await withOwnerDb((db) => copyDemoCompany(db, orgId));
  // Open one connection as the connector before the tests start. The first
  // connection through the local Hyperdrive proxy to a just-made Neon branch
  // is sometimes dropped while the branch's compute wakes up; that is the
  // network, not the role, so it shouldn't fail the first test.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await withDb((db) => db.query("SELECT 1"));
      break;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
});

// The Postgres error code a statement fails with, or undefined if it worked.
async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

// Runs fn in a transaction that is always rolled back.
function inRollback<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withDb(async (db) => {
    await db.query("BEGIN");
    try {
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

describe("the connector role the Worker connects as", () => {
  it("is stockroom_app, not the owner", async () => {
    const { rows } = await withDb((db) => db.query<{ who: string }>("SELECT current_user AS who"));
    expect(rows[0]?.who).toBe("stockroom_app");
  });

  it("has no BYPASSRLS, so row-level security will apply to it", async () => {
    const { rows } = await withDb((db) =>
      db.query<{ rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
        "SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user",
      ),
    );
    // A role made in the Neon console joins neon_superuser and gets BYPASSRLS,
    // which skips every policy. This fails if that ever happens to this role.
    expect(rows[0]?.rolbypassrls).toBe(false);
    expect(rows[0]?.rolsuper).toBe(false);
    expect(rows[0]?.rolcreaterole).toBe(false);
    expect(rows[0]?.rolcreatedb).toBe(false);
  });

  it("isn't a member of any role that could give it more (such as neon_superuser)", async () => {
    const { rows } = await withDb((db) =>
      db.query<{ role: string }>(
        `SELECT r.rolname AS role FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
          WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("can read the sales tables and the old spreadsheet (with its company set)", async () => {
    const { rows } = await forTenant(sharedTenant(orgId), (db) =>
      db.query<{ orders: number; flat: number }>(
        `SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat`,
        [orgId],
      ),
    );
    expect(rows[0]).toEqual({ orders: 139, flat: 279 });
  });

  it("can write an order and its lines (with its company set)", async () => {
    const lines = await inRollback(async (db) => {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const order = await db.query<{ order_id: number }>(
        `INSERT INTO orders (org_id, order_no, customer_id, order_date)
         SELECT org_id, 'TEST-1', customer_id, current_date FROM customers WHERE org_id = $1 LIMIT 1
         RETURNING order_id`,
        [orgId],
      );
      const inserted = await db.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT org_id, $2, product_id, 2, list_price FROM products WHERE org_id = $1 LIMIT 2`,
        [orgId, order.rows[0]!.order_id],
      );
      return inserted.rowCount;
    });
    expect(lines).toBe(2);
  });

  it("can't change or delete existing rows, or empty a table", async () => {
    expect(await errorCode(inRollback((db) => db.query("UPDATE products SET list_price = 0 WHERE org_id = $1", [orgId])))).toBe("42501");
    expect(await errorCode(inRollback((db) => db.query("DELETE FROM orders WHERE org_id = $1", [orgId])))).toBe("42501");
    expect(await errorCode(inRollback((db) => db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'x@example.com', 'Y')", [orgId])))).toBe("42501");
    // Row-level security doesn't cover TRUNCATE, so the role must not have it.
    expect(await errorCode(inRollback((db) => db.query("TRUNCATE order_items")))).toBe("42501");
  });

  it("can't change the schema", async () => {
    expect(await errorCode(inRollback((db) => db.query("CREATE TABLE public.sneaky (id int)")))).toBe("42501");
    expect(await errorCode(inRollback((db) => db.query("CREATE TABLE staging.sneaky (id int)")))).toBe("42501");
    expect(await errorCode(inRollback((db) => db.query("ALTER TABLE orders ADD COLUMN sneaky int")))).toBe("42501");
    expect(await errorCode(inRollback((db) => db.query("DROP TABLE order_items")))).toBe("42501");
  });

  it("can't read the migration record or the teaching tables", async () => {
    for (const table of ["schema_migrations", "staging.sales_lines_1nf", "staging.orders_2nf"]) {
      expect(await errorCode(inRollback((db) => db.query(`SELECT 1 FROM ${table} LIMIT 1`)))).toBe("42501");
    }
  });
});
