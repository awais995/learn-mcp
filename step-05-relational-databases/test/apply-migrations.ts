import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in the test's local D1 before any test runs.
// Applying is idempotent: already-applied migrations are skipped.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
