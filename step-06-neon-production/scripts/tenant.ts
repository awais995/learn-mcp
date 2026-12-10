// The owner's scripts set the company exactly as the Worker's forTenant()
// does (src/db/client.ts): inside a transaction, as a $1 parameter, local to
// that transaction. Row-level security is FORCEd (migration 0008), so the
// policies apply to the tables' owner too; a script that forgot to set the
// company would see and write nothing. (On Neon the owner also has
// BYPASSRLS, which would hide that mistake, so these scripts don't rely on
// it.) This file can't import src/db/client.ts, which only runs inside a
// Worker, so the one line that matters is repeated here.

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

// Sets the company for the transaction already open on db.
export async function setTenant(db: Queryable, orgId: string): Promise<void> {
  if (!orgId) throw new Error("setTenant needs a company");
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// BEGIN, set the company, run fn, COMMIT (ROLLBACK if fn throws).
export async function inTenant<T>(db: Queryable, orgId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await setTenant(db, orgId);
    const result = await fn();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
