import { env, waitUntil } from "cloudflare:workers";
import { Client } from "pg";

// The one way the Worker talks to Neon. Tools call withDb() and never import
// pg themselves, so how we connect (today a connection string, from step 6
// Hyperdrive) changes in this file alone.
//
// A new Client for every request, never a pool kept at module level: a Worker
// keeps nothing in memory between requests (book lesson 17.4), and a
// connection opened in one request can't be reused safely in another.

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

export async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.DATABASE_URL,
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
