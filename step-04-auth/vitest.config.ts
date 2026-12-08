import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations in Node.js; test/apply-migrations.ts applies them
  // to the test's local copy of the auth database before the tests run.
  const migrations = await readD1Migrations("./migrations");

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
          },
        },
      }),
    ],
    // Create the auth tables, then sign in, before each test file runs.
    test: {
      setupFiles: ["./test/apply-migrations.ts", "./test/sign-in.ts"],
      // The SSO plugin's SAML library (samlify, @xmldom/xmldom) is CommonJS.
      // Loading it file by file inside the Workers test runtime fails on
      // Windows ("Module not found: ./conventions"), so pre-bundle it into one
      // ES module first, as wrangler does for `dev` and `deploy`.
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ["samlify", "@xmldom/xmldom"],
            // Node's built-in modules come from the Workers runtime, not npm.
            rolldownOptions: { external: [/^node:/, ...builtinModules] },
          },
        },
      },
    },
  };
});
