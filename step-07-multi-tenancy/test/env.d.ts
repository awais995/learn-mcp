import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in the tests (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      BETTER_AUTH_SECRET: string;
      // The test database's owner connection string (test/owner-db.ts).
      TEST_OWNER_DATABASE_URL: string;
      // The enterprise test database's owner connection string.
      TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
    }
  }
}
