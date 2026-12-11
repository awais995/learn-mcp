// Applies the numbered migrations in db/migrations/ to EVERY tenant
// database: the shared one first, then each dedicated enterprise database on
// the allowlist (src/tenant/databases.ts). Same files, same order, each
// database keeping its own record in schema_migrations.
//
//   npm run neon:migrate:all:dev      dev branches     (reads .env.dev)
//   npm run neon:migrate:all:step07   step-07 branches (reads .env.step-07)
//
// The .env file holds one OWNER string per database:
//   MIGRATION_DATABASE_URL                        the shared database
//   MIGRATION_DATABASE_URL_<BINDING>              each dedicated database,
//                                                 e.g. ..._HYPERDRIVE_ENTERPRISE
// A dedicated database on the allowlist with no string is an error, not a
// skip: a database left behind on an old schema is how tenants drift.
//
// It carries on past a failure, so one broken database doesn't hold back the
// rest, then lists what failed and exits with an error.

import { resolve } from "node:path";
import { DEDICATED_DATABASES } from "../src/tenant/databases.ts";
import { migrate } from "./migrate.ts";

const dir = resolve(import.meta.dirname, "../db/migrations");

const targets: { name: string; variable: string }[] = [
  { name: "shared", variable: "MIGRATION_DATABASE_URL" },
  ...DEDICATED_DATABASES.map((binding) => ({ name: binding, variable: `MIGRATION_DATABASE_URL_${binding}` })),
];

async function main(): Promise<void> {
  const missing = targets.filter((t) => !process.env[t.variable]);
  if (missing.length > 0) {
    console.error(`Missing in the .env file: ${missing.map((t) => t.variable).join(", ")}. See .env.example. Nothing was migrated.`);
    process.exitCode = 1;
    return;
  }

  // Two names pointing at one database would hide a missing database.
  const hosts = targets.map((t) => {
    const url = new URL(process.env[t.variable]!);
    return `${url.hostname}${url.pathname}`.replace("-pooler.", ".");
  });
  if (new Set(hosts).size !== hosts.length) {
    console.error("Two of the MIGRATION_DATABASE_URL* strings point at the same database. Each tenant database needs its own. Nothing was migrated.");
    process.exitCode = 1;
    return;
  }

  const failed: string[] = [];
  for (const [i, target] of targets.entries()) {
    console.log(`\n== ${target.name} (${hosts[i]})`);
    try {
      await migrate(process.env[target.variable]!, dir, (line) => console.log(`   ${line}`));
    } catch (error) {
      console.error(`   FAILED: ${(error as Error).message}`);
      failed.push(target.name);
    }
  }

  console.log("");
  if (failed.length > 0) {
    console.error(`Migrations failed on: ${failed.join(", ")}. The others are up to date. Fix it with a new migration and run this again.`);
    process.exitCode = 1;
  } else {
    console.log(`All ${targets.length} tenant databases are up to date.`);
  }
}

await main();
