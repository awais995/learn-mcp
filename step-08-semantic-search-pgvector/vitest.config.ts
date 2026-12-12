import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { createTestDatabase } from "./test/db/test-database.ts";

// Runs the tests inside the Workers runtime (workerd), using the same
// cloudflare.config.ts as `npm run dev` and `npm run deploy`.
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
  // config. Set it in the environment too, because reading the config
  // refuses a Hyperdrive binding that has no local connection string.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testDb.connectorUrl;
  // The enterprise tier's own database: a second test database.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = testDb.enterprise.connectorUrl;

  return {
    // The same Zod alias as vite.config.ts (see the comment there).
    resolve: { alias: { "zod/v4": "zod" } },
    plugins: [
      cloudflareTest({
        // Read cloudflare.config.ts. Remote bindings off: the tests never reach
        // a real Cloudflare resource and need no Cloudflare login.
        config: true,
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, never used outside the tests.
            BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters-long",
            BETTER_AUTH_URL: "http://localhost",
            // The test embedder (src/embeddings/model.ts): no Workers AI call,
            // so the tests need no network and no Cloudflare login.
            EMBEDDINGS: "test",
            // The pretend identity provider in test/fake-idp.ts.
            SSO_IDP_ORIGINS: "https://idp.acme.example",
            // Seeding and checks run as the owner (test/owner-db.ts).
            TEST_OWNER_DATABASE_URL: testDb.url,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: testDb.enterprise.url,
          },
          hyperdrives: { HYPERDRIVE: testDb.connectorUrl, HYPERDRIVE_ENTERPRISE: testDb.enterprise.connectorUrl },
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
      // Run one test file at a time. Each file opens many connections, and
      // the small Neon compute behind the test branch drops some ("Connection
      // terminated unexpectedly", "Query read timeout") under load. Two at a
      // time was enough in step 6; step 7 seeds two databases (shared and
      // enterprise) on the same compute and has twice as many files.
      maxWorkers: 1,
      // The SSO plugin's SAML library (samlify, @xmldom/xmldom) is CommonJS.
      // Loading it file by file inside the Workers test runtime fails on
      // Windows ("Module not found: ./conventions"), so pre-bundle it into one
      // ES module first, as the build does for `dev` and `deploy`.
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
