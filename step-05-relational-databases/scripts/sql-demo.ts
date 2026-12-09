// Runs a demo SQL file statement by statement against your dev branch and
// prints each result, with the comment above it, so you can read along.
//
//   npm run neon:demo -- db/demos/flat-sales-anomalies.sql
//
// Reads MIGRATION_DATABASE_URL from .env.dev. Only for files we wrote: it
// splits statements on a ";" at the end of a line, which is enough for them.

import { readFileSync } from "node:fs";
import { Client, types } from "pg";

// Show dates as 2026-03-17 and counts as numbers, as the SQL Editor does.
types.setTypeParser(1082, (value) => value);
types.setTypeParser(20, (value) => Number(value));

const file = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!file || !url) {
  console.error("Usage: npm run neon:demo -- <file.sql>   (MIGRATION_DATABASE_URL comes from .env.dev)");
  process.exit(1);
}

const statements = readFileSync(file, "utf8")
  .split(/;\s*$/m)
  .map((s) => s.trim())
  .filter((s) => s.replace(/--.*$/gm, "").trim() !== "");

const client = new Client({ connectionString: url });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  for (const statement of statements) {
    const lead = /^((--.*)?\s*\n)+/.exec(statement + "\n")?.[0] ?? "";
    const comment = lead.trim();
    const sql = statement.slice(lead.length).trim();
    if (comment) console.log(`\n${comment}`);
    console.log(`> ${sql.split("\n")[0]}${sql.includes("\n") ? " ..." : ""}`);
    try {
      const result = await client.query(sql);
      if (result.rows.length > 0) console.table(result.rows);
      else if (result.command && result.rowCount !== null) console.log(`  ${result.command}: ${result.rowCount} row(s)`);
    } catch (error) {
      console.log(`  ERROR (as expected?): ${(error as Error).message}`);
    }
  }
} finally {
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
