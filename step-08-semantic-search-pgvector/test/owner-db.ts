import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { Db } from "../src/db/client";

// The test database's OWNER connection (see vitest.config.ts), for test setup
// and for checks the connector role isn't allowed to run: seeding companies,
// reading the teaching tables, asking Postgres about roles and privileges.
// The owner is what your migration and seed scripts use. The Worker itself,
// and every tool under test, still goes through HYPERDRIVE as stockroom_app.
//
// Its own client, with longer limits than the Worker's (5 s to connect, 10 s
// per query): seeding a whole demo company over the internet to a small Neon
// compute can take longer than 10 s, and that is setup, not the server.
async function withOwner<T>(connectionString: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 30_000, query_timeout: 60_000 });
  client.on("error", () => {}); // a drop after use is reported by the query that hit it
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export function withOwnerDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withOwner(env.TEST_OWNER_DATABASE_URL, fn);
}

// The same, for the enterprise company's own test database
// (HYPERDRIVE_ENTERPRISE), to seed and inspect the dedicated tier.
export function withEnterpriseOwnerDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withOwner(env.TEST_ENTERPRISE_OWNER_DATABASE_URL, fn);
}
