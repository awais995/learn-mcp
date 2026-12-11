// Applies the numbered SQL files in db/migrations/ to a Postgres database,
// in order, each exactly once, and records which ones ran.
//
//   npm run neon:migrate:dev      your dev branch    (reads .env.dev)
//   npm run neon:migrate:step07   the step-07 branch (reads .env.step-07)
//
// Both files hold MIGRATION_DATABASE_URL: the branch's *owner* connection
// string, which may create and change tables. The Worker never sees it.
// Node runs this TypeScript file directly (no build step, no extra tools).

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";

// 0001_create_flat_sales.sql: four digits, then a short snake_case name.
const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

// Any fixed number: every run takes this lock, so two runs at once (two
// terminals, or a test run and you) wait for each other instead of colliding.
const LOCK_KEY = 5_050_505;

export type Migration = { name: string; sql: string; checksum: string };

export function readMigrations(dir: string): Migration[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  const seen = new Set<string>();
  return names.map((name) => {
    const match = FILE_NAME.exec(name);
    if (!match) throw new Error(`${name}: migration files are named like 0001_create_tables.sql`);
    if (seen.has(match[1]!)) throw new Error(`${name}: two migrations share the number ${match[1]}`);
    seen.add(match[1]!);
    const sql = readFileSync(join(dir, name), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

export async function migrate(
  connectionString: string,
  dir: string,
  log: (line: string) => void = console.log,
): Promise<string[]> {
  const migrations = readMigrations(dir);
  const client = new Client({ connectionString });
  client.on("error", (error) => log(`connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);

    // The record of what ran. name is the primary key, so a migration can be
    // recorded only once.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM public.schema_migrations",
    );
    const applied = new Map(rows.map((row) => [row.name, row.checksum]));

    // A file that already ran must never change: other databases have the old
    // version. Fix a mistake with a new migration instead (book lesson 19.6).
    for (const m of migrations) {
      const old = applied.get(m.name);
      if (old && old !== m.checksum) {
        throw new Error(`${m.name} was edited after it ran. Put the change in a new migration.`);
      }
    }

    const ran: string[] = [];
    for (const m of migrations) {
      if (applied.has(m.name)) continue;
      // One transaction per file: if any statement fails, none of the file's
      // changes stay, and it isn't recorded, so you can fix it and run again.
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [
          m.name,
          m.checksum,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${m.name} failed and was rolled back: ${(error as Error).message}`, { cause: error });
      }
      log(`applied ${m.name}`);
      ran.push(m.name);
    }
    if (ran.length === 0) log("nothing to apply: the database is up to date");
    return ran;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    await client.end();
  }
}

// Run from the command line (not when a test imports this file).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    console.error("MIGRATION_DATABASE_URL is not set. See .env.example.");
    process.exit(1);
  }
  const dir = resolve(import.meta.dirname, "../db/migrations");
  migrate(url, dir).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
