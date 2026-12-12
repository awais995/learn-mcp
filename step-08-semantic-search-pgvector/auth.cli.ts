// Used only by the Better Auth CLI, in Node.js, to generate the D1 schema:
//   npm run auth:generate -- --output migrations/000N_<name>.sql
// The CLI can't reach D1 (only a Worker can), so it builds the same config on
// an in-memory SQLite database (D1 is SQLite) that already has every migration
// in ./migrations applied. The new file then holds only what changed since.
// Never deployed; the values are placeholders.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./src/auth/config";

const options = authOptions({
  AUTH_DB: undefined as unknown as D1Database, // replaced just below
  BETTER_AUTH_SECRET: "cli-only-placeholder-secret-not-used-at-runtime",
  BETTER_AUTH_URL: "http://localhost:8787",
});

const db = new DatabaseSync(":memory:");
for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
  db.exec(readFileSync(`migrations/${file}`, "utf8"));
}

export const auth = betterAuth({ ...options, database: db });
