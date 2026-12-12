// Gives the connector role (stockroom_app, migration 0006) a new password and
// puts its connection string where the Worker will use it, with no copying
// and pasting of passwords:
//
//   npm run neon:connector:dev      step-08-dev branch (.env.dev)
//       writes CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE to
//       your git-ignored .env file, which `npm run dev` reads.
//   npm run neon:connector:step08   step-08 branch (.env.step-08)
//       creates the Hyperdrive config learn-mcp-step-08-db (query caching
//       off) with `cf hyperdrive create` and writes its id into
//       cloudflare.config.ts, or, if cloudflare.config.ts already has the
//       id, replaces that config's settings with the new password.
//
// You run it in your own terminal, not your coding agent: it handles the
// role's password, which no agent should see.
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

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { DEDICATED_DATABASES, isDedicatedDatabase } from "../src/tenant/databases.ts";
import { readBindingId, ROOT, runCf, writeBindingId } from "./cf.ts";

const ROLE = "stockroom_app";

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

// 4b. step08: the Hyperdrive config, with query caching off. cf sets
//     caching only through the raw request (--body), so the script builds
//     it here; the password goes straight from this process to cf and is
//     never printed or written to a file. Hyperdrive always uses TLS to
//     Neon, so the origin needs no sslmode.
const body = JSON.stringify({
  name: HYPERDRIVE_NAME,
  origin: {
    scheme: "postgres",
    host: connectorUrl.hostname,
    port: Number(connectorUrl.port || 5432),
    database: decodeURIComponent(connectorUrl.pathname.slice(1)),
    user: ROLE,
    password,
  },
  caching: { disabled: true },
});
const existingId = readBindingId(BINDING);
// A new config the first time; after that, replace the one whose id is in
// cloudflare.config.ts with the same settings and the new password.
const result = existingId
  ? runCf(["hyperdrive", "replace", existingId, "--body", body])
  : runCf(["hyperdrive", "create", "--body", body], { capture: true });
if (result.status !== 0) fail(`cf stopped with exit code ${result.status}. The password was changed, so run this again once the problem is fixed.`);
if (existingId) {
  console.log(`Updated the Hyperdrive config ${HYPERDRIVE_NAME} (${existingId}) with the new password, caching off.`);
} else {
  // The response holds the new config (never the password); show it and
  // take its id.
  console.log(result.stdout);
  const id = /"id"\s*:\s*"([0-9a-f]{32})"/.exec(result.stdout)?.[1];
  if (!id) fail(`Created ${HYPERDRIVE_NAME}, but couldn't find its id in cf's output. Copy the id from the Cloudflare dashboard into the ${BINDING} binding in cloudflare.config.ts.`);
  writeBindingId(BINDING, id);
  console.log(`Created the Hyperdrive config ${HYPERDRIVE_NAME} (caching off) and wrote its id ${id} into the ${BINDING} binding in cloudflare.config.ts.`);
}
}

main().catch((error: unknown) => {
  console.error(error instanceof Stop ? error.message : `Stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
