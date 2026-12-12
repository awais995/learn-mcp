// Gives the connector role (stockroom_app, migration 0006) a new password and
// puts its connection string where the Worker will use it, with no copying
// and pasting of passwords:
//
//   npm run neon:connector:dev      step-08-dev branch (.env.dev)
//       writes CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE to
//       your git-ignored .env file, which `npm run dev` reads.
//   npm run neon:connector:step08   step-08 branch (.env.step-08)
//       creates the Hyperdrive config learn-mcp-step-08-db (query caching
//       off) and writes its id into wrangler.jsonc, or, if wrangler.jsonc
//       already has the id, updates that config with the new password.
//
// Steps: rotate the password with the OWNER connection in the .env file,
// build the connector's connection string (same host, user stockroom_app,
// Neon's direct endpoint, not the -pooler one), prove it connects as a role
// with no BYPASSRLS that can't change the schema, then hand it on.
// The password is never printed. Running it again just rotates it.
// Add --dry-run to stop after the checks.
//
// From step 7, the same for an enterprise company's own database: add
// --database <BINDING> (a name from src/tenant/databases.ts). The owner
// string then comes from MIGRATION_DATABASE_URL_<BINDING> in the same .env
// file, the local string goes to CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>,
// and the Hyperdrive config is learn-mcp-step-08-<name>-db on that binding:
//
//   npm run neon:connector:enterprise:dev
//   npm run neon:connector:enterprise:step08

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { DEDICATED_DATABASES, isDedicatedDatabase } from "../src/tenant/databases.ts";

const ROLE = "stockroom_app";
const ROOT = resolve(import.meta.dirname, "..");

const target = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (target !== "dev" && target !== "step08") {
  console.error("Usage: npm run neon:connector:dev   or   npm run neon:connector:step08");
  process.exit(1);
}

// Which database: the shared one (binding HYPERDRIVE) unless --database names
// a dedicated one from the allowlist.
const databaseArg = process.argv[process.argv.indexOf("--database") + 1];
const dedicated = process.argv.includes("--database") ? databaseArg : undefined;
if (dedicated !== undefined && !isDedicatedDatabase(dedicated)) {
  console.error(`--database must be one of: ${DEDICATED_DATABASES.join(", ")} (src/tenant/databases.ts).`);
  process.exit(1);
}
const BINDING = dedicated ?? "HYPERDRIVE";
const OWNER_VAR = dedicated ? `MIGRATION_DATABASE_URL_${dedicated}` : "MIGRATION_DATABASE_URL";
const HYPERDRIVE_NAME = dedicated
  ? `learn-mcp-step-08-${dedicated.replace(/^HYPERDRIVE_/, "").toLowerCase().replace(/_/g, "-")}-db`
  : "learn-mcp-step-08-db";
const LOCAL_VAR = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${BINDING}`;
const BRANCH = `${dedicated ? `${dedicated} database, ` : ""}${target === "dev" ? "step-08-dev" : "step-08"} branch`;

const ownerUrl = process.env[OWNER_VAR] ?? "";
if (!ownerUrl) {
  const file = target === "dev" ? ".env.dev" : ".env.step-08";
  console.error(`${OWNER_VAR} is not set. Put the ${BRANCH}'s OWNER string in ${file} (see .env.example).`);
  process.exit(1);
}

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error(`connection error: ${error.message}`));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Stop with a message. main() below prints it and sets the exit code, and
// the script ends on its own (process.exit can cut off output on Windows).
class Stop extends Error {}
function fail(message: string): never {
  throw new Stop(message);
}

async function main(): Promise<void> {

// 1. A new password, set by the owner. ALTER ROLE can't take a $1 parameter,
//    so let Postgres quote the value.
const ownerHost = new URL(ownerUrl).hostname;
console.log(`Setting a new password for ${ROLE} on ${ownerHost} (${BRANCH}) ...`);
const password = randomBytes(24).toString("base64url");
await withClient(ownerUrl, async (owner) => {
  const exists = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
  if (exists.rowCount === 0) {
    fail(`There is no ${ROLE} role on this branch yet. Run npm run neon:migrate:all:${target} first (migration 0006 creates it).`);
  }
  const { rows } = await owner.query<{ sql: string }>(`SELECT format('ALTER ROLE ${ROLE} WITH PASSWORD %L', $1::text) AS sql`, [password]);
  await owner.query(rows[0]!.sql);
});

// 2. The connector's connection string: same database, the connector role,
//    and Neon's direct endpoint. Hyperdrive pools connections itself, so it
//    must not sit in front of Neon's own pooler (PgBouncer) as a second pool.
const connectorUrl = new URL(ownerUrl);
connectorUrl.username = ROLE;
connectorUrl.password = password;
connectorUrl.hostname = connectorUrl.hostname.replace("-pooler.", ".");
connectorUrl.searchParams.delete("channel_binding");
connectorUrl.searchParams.set("sslmode", "verify-full");

// 3. Prove it: connects as the connector, has no BYPASSRLS, can read sales,
//    and Postgres refuses it a schema change.
try {
  await withClient(connectorUrl.toString(), async (db) => {
    const { rows } = await db.query<{ who: string; bypass: boolean }>(
      "SELECT current_user AS who, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user",
    );
    if (rows[0]?.who !== ROLE) throw new Error(`Connected as ${rows[0]?.who}, not ${ROLE}.`);
    if (rows[0]?.bypass !== false) throw new Error(`${ROLE} has BYPASSRLS, so row-level security would not apply. Don't use it.`);
    const orders = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
    console.log(`${ROLE} connects (no BYPASSRLS): it can see ${orders.rows[0]?.n} orders.`);
    const ddl = await db.query("CREATE TABLE public.connector_check (id int)").then(
      () => "allowed",
      (error: { code?: string }) => (error.code === "42501" ? "refused" : `failed (${error.code})`),
    );
    if (ddl !== "refused") throw new Error(`Expected a schema change to be refused, but it was ${ddl}. Don't use this role.`);
    console.log(`${ROLE} can't change the schema: Postgres refused CREATE TABLE.`);
  });
} catch (error) {
  fail(`The connector string didn't work: ${(error as Error).message}`);
}

if (dryRun) {
  console.log("Dry run: nothing written.");
  return;
}

// 4a. dev: the local connection string for `npm run dev`, in .env.
if (target === "dev") {
  const envFile = resolve(ROOT, ".env");
  const lines = existsSync(envFile) ? readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => !l.startsWith(`${LOCAL_VAR}=`) && l !== "") : [];
  lines.push(`${LOCAL_VAR}=${connectorUrl.toString()}`);
  writeFileSync(envFile, `${lines.join("\n")}\n`);
  console.log(`Wrote ${LOCAL_VAR} to .env (git-ignored). npm run dev now connects to the ${BRANCH} as ${ROLE} through ${BINDING}.`);
  return;
}

// 4b. step08: the Hyperdrive config, with query caching off. Hyperdrive
//     always uses TLS to Neon, so the string needs no sslmode.
const hyperdriveUrl = new URL(connectorUrl);
hyperdriveUrl.search = "";
const wranglerConfig = resolve(ROOT, "wrangler.jsonc");
const match = new RegExp(`"binding":\\s*"${BINDING}",\\s*"id":\\s*"([^"]+)"`).exec(readFileSync(wranglerConfig, "utf8"));
if (!match) fail(`wrangler.jsonc has no hyperdrive entry with "binding": "${BINDING}" followed by its "id". Add one first.`);
const id = match?.[1];
const args =
  !id || id.startsWith("REPLACE_")
    ? // --binding: Wrangler writes the new id into the existing binding
      // instead of asking to add a second one.
      ["hyperdrive", "create", HYPERDRIVE_NAME, `--connection-string=${hyperdriveUrl}`, "--caching-disabled", "--binding", BINDING]
    : ["hyperdrive", "update", id, `--connection-string=${hyperdriveUrl}`, "--caching-disabled"];

// Run Wrangler with Node directly, not through a shell, so the & and ? in a
// connection string can't be read as shell syntax on Windows.
const wrangler = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
const result = spawnSync(process.execPath, [wrangler, ...args], { cwd: ROOT, stdio: "inherit" });
if (result.status !== 0) fail(`Wrangler stopped with exit code ${result.status}. The password was changed, so run this again once the problem is fixed.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Stop ? error.message : `Stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
