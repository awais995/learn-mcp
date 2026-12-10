import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { createTestDatabase } from "./test/db/test-database.ts";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations in Node.js; test/apply-migrations.ts applies them
  // to the test's local copy of the auth database before the tests run.
  const migrations = await readD1Migrations("./migrations");

  // A Postgres database of this run's own, migrated from zero (see
  // test/db/test-database.ts). .env.test says where to make it; it is
  // git-ignored, like .dev.vars. test/db/global-teardown.ts removes it.
  if (existsSync(".env.test")) process.loadEnvFile(".env.test");
  const testDb = await createTestDatabase();
  (globalThis as { stockroomTestDbCleanup?: () => Promise<void> }).stockroomTestDbCleanup = testDb.cleanup;

  // The Worker reaches Postgres only through its HYPERDRIVE binding, as the
  // connector role. In the tests, as in `npm run dev`, the binding points
  // straight at a database (here this run's own) instead of a Hyperdrive
  // config. Set it in the environment too, because reading wrangler.jsonc
  // refuses a Hyperdrive binding that has no local connection string.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testDb.connectorUrl;

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, never used outside the tests.
            BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters-long",
            BETTER_AUTH_URL: "http://localhost",
            // Seeding and checks run as the owner (test/owner-db.ts).
            TEST_OWNER_DATABASE_URL: testDb.url,
          },
          hyperdrives: { HYPERDRIVE: testDb.connectorUrl },
        },
      }),
    ],
    // Create the auth tables, then sign in, before each test file runs.
    test: {
      setupFiles: ["./test/apply-migrations.ts", "./test/sign-in.ts"],
      globalSetup: ["./test/db/global-teardown.ts"],
      // The tests talk to a real Neon database over the internet, and each
      // tool call opens its own connection (TLS and all), so a test that
      // signs in two users and makes several calls needs more than the
      // default 5 seconds. Far from Neon's region, a single call can take 1s.
      testTimeout: 30_000,
      // beforeAll hooks seed two whole companies over the network to Neon,
      // which takes longer than vitest's default 10 s from far away.
      hookTimeout: 120_000,
      // Run at most two test files at once. Each file opens many connections,
      // and a small Neon compute drops some ("Connection terminated
      // unexpectedly") when all 16 files hit it together.
      maxWorkers: 2,
      // The SSO plugin's SAML library (samlify, @xmldom/xmldom) is CommonJS.
      // Loading it file by file inside the Workers test runtime fails on
      // Windows ("Module not found: ./conventions"), so pre-bundle it into one
      // ES module first, as wrangler does for `dev` and `deploy`.
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            // pg (node-postgres) is CommonJS too and fails the same way
            // ("Module not found: ./client").
            include: ["samlify", "@xmldom/xmldom", "pg"],
            // Node's built-in modules and cloudflare:sockets (which pg uses to
            // open its TCP connection) come from the Workers runtime, not npm.
            rolldownOptions: { external: [/^node:/, /^cloudflare:/, ...builtinModules] },
          },
        },
      },
    },
  };
});
