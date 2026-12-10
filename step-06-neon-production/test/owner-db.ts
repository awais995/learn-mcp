import { env } from "cloudflare:workers";
import { type Db, withDatabase } from "../src/db/client";

// The test database's OWNER connection (see vitest.config.ts), for test setup
// and for checks the connector role isn't allowed to run: seeding companies,
// reading the teaching tables, asking Postgres about roles and privileges.
// The owner is what your migration and seed scripts use. The Worker itself,
// and every tool under test, still goes through HYPERDRIVE as stockroom_app.
export function withOwnerDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withDatabase(env.TEST_OWNER_DATABASE_URL, fn);
}
