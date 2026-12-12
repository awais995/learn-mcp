import { env, waitUntil } from "cloudflare:workers";
import { Client } from "pg";
import { connectionStringFor, type TenantRoute } from "../tenant/router";

// The one way the Worker talks to Neon. Tools call forTenant() and never import
// pg themselves, so how we connect changes in this file alone.
//
// From step 6 the Worker reaches Neon only through the HYPERDRIVE binding,
// as the connector role stockroom_app (migration 0006). It holds no
// connection string of its own: env.HYPERDRIVE.connectionString points at
// Hyperdrive, which keeps a pool of open connections to Neon.
//
// Still a new Client for every request, never a pool kept at module level: a
// Worker keeps nothing in memory between requests (book lesson 17.4). With
// Hyperdrive that's cheap, because the Client only opens a short hop to
// Cloudflare's pool, not a new TLS connection to Neon. The pooling happens in
// Hyperdrive, not here.

// What a tool gets: something it can run parameterized queries on.
export type Db = Pick<Client, "query">;

// Thrown when Neon can't be reached, so a tool can return a clear,
// recoverable error ("try again shortly") instead of a stack trace.
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The sales database is unavailable right now. Try again shortly.", { cause });
    this.name = "DatabaseUnavailableError";
  }
}

// A connection through Hyperdrive, as the connector role, with no company
// set. Row-level security (migration 0008) then shows it no business rows at
// all. Tools never use this: they use forTenant() below.
export function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withDatabase(env.HYPERDRIVE.connectionString, fn);
}

// The same, for a connection string you name. Tools never call this; the
// tests use it to reach an unreachable address or the test database's owner.
export async function withDatabase<T>(connectionString: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString,
    // Fail fast rather than hold the model's tool call open.
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
  });

  // pg reports a connection that drops while idle (Neon restarting, a network
  // blip) as an "error" event. With no listener, Node-style event emitters
  // throw it as an unhandled error, which crashes the whole request. With
  // one, it is logged and the query that was waiting simply fails.
  // closing: once we end the connection ourselves, the socket closing is
  // expected, not an error worth logging.
  let closing = false;
  client.on("error", (error) => {
    if (closing) return;
    console.error(JSON.stringify({ event: "db_client_error", message: error.message }));
  });

  try {
    await client.connect();
  } catch (error) {
    console.error(JSON.stringify({ event: "db_connect_failed", message: errorMessage(error) }));
    throw new DatabaseUnavailableError(error);
  }

  try {
    return await fn(client);
  } finally {
    // Close the connection after the response is sent, not before it.
    closing = true;
    waitUntil(
      client.end().catch((error: unknown) => {
        console.error(JSON.stringify({ event: "db_close_failed", message: errorMessage(error) }));
      }),
    );
  }
}

// What forTenant needs to know: the company, from the verified token, and
// where its data lives (tier and database), from the tenants table. A
// TenantContext from src/tenant fits. Never from tool input.
export type { TenantRoute };

// THE way every tool reaches business data (book lesson 19.9):
//   1. asks the tenant router (src/tenant/router.ts) for this company's
//      database: the shared Hyperdrive config or the company's own one, so
//      no tool knows which tier it is on,
//   1b. opens one transaction on one connection to it,
//   2. sets the company for that transaction only:
//        SELECT set_config('app.tenant_id', $1, true)
//      The company is a $1 parameter, never pasted into the SQL. The "true"
//      makes it local to the transaction, so it is gone at COMMIT, before
//      Hyperdrive hands this Neon connection to the next request, which
//      may be another company's. A plain SET would stay on the connection.
//   3. runs fn, the tool's queries, which row-level security now limits to
//      this company's rows,
//   4. commits, or rolls back if fn throws.
export function forTenant<T>(ctx: TenantRoute, fn: (db: Db) => Promise<T>): Promise<T> {
  // An empty company would make every policy compare with '' (no rows), but
  // it is a bug upstream, so say so rather than return an empty answer.
  if (!ctx.orgId) throw new Error("forTenant was called without a company");
  const connectionString = connectionStringFor(ctx);
  // One line per tenant transaction: which company, which tier, and which
  // Hyperdrive binding (so which Neon database) the router chose. Read it
  // with `npx cf observability tail --worker learn-mcp-step-08` or in Workers Logs. Company and binding only:
  // never the connection string, a query or a row.
  console.log(JSON.stringify({ event: "tenant_db", orgId: ctx.orgId, tier: ctx.tier, database: ctx.database ?? "HYPERDRIVE" }));
  return withTransactionOn(connectionString, async (db) => {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    return fn(db);
  });
}

// Runs fn inside one transaction on one connection: COMMIT if fn returns,
// ROLLBACK if it throws, so a multi-statement write either happens in full or
// not at all. This file is the only place that opens a transaction, and only
// forTenant calls it (no exported way to open one without a company and a
// route).
function withTransactionOn<T>(connectionString: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return withDatabase(connectionString, async (db) => {
    await db.query("BEGIN");
    try {
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      // If the connection itself broke, ROLLBACK fails too; the original
      // error is the one worth reporting, and Postgres discards the
      // unfinished transaction when the connection closes anyway.
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
