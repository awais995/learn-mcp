// Gives the deployed Worker its DATABASE_URL in one step, with no copying
// and pasting of passwords:
//
//   npm run neon:reader:step05
//
// 1. makes a new random password for stockroom_reader (the read-only login
//    from migration 0005, which you created once in the Neon SQL Editor),
// 2. sets it with the owner connection in .env.step-05,
// 3. builds the reader's connection string (same host, user stockroom_reader),
// 4. checks that it can read but not write,
// 5. hands it to `wrangler secret put DATABASE_URL` on standard input.
//
// The password is never printed. Running it again just rotates the password.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Client } from "pg";

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!ownerUrl) {
  console.error("MIGRATION_DATABASE_URL is not set. Put the step-05 owner string in .env.step-05 (see .env.example).");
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

const password = randomBytes(24).toString("base64url");

// ALTER ROLE can't take a $1 parameter, so let Postgres quote the value.
await withClient(ownerUrl, async (owner) => {
  const exists = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader'");
  if (exists.rowCount === 0) {
    throw new Error(
      "There is no stockroom_reader role on this branch yet. Create it once in the Neon SQL Editor (see NOTES.md), then run this again.",
    );
  }
  const { rows } = await owner.query<{ sql: string }>("SELECT format('ALTER ROLE stockroom_reader WITH PASSWORD %L', $1::text) AS sql", [
    password,
  ]);
  await owner.query(rows[0]!.sql);
}).catch((error: unknown) => {
  console.error((error as Error).message);
  process.exit(1);
});

const readerUrl = new URL(ownerUrl);
readerUrl.username = "stockroom_reader";
readerUrl.password = password;

// Prove it: the reader can count orders, and Postgres refuses it a write.
try {
  await withClient(readerUrl.toString(), async (reader) => {
    const { rows } = await reader.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
    console.log(`Reader connects: it can see ${rows[0]?.n} orders across all companies.`);
    const write = await reader.query("DELETE FROM orders WHERE false").then(
      () => "allowed",
      (error: { code?: string }) => (error.code === "42501" ? "refused" : `failed (${error.code})`),
    );
    if (write !== "refused") throw new Error(`Expected a write to be refused, but it was ${write}. Don't use this role.`);
    console.log("Reader is read-only: Postgres refused a write.");
  });
} catch (error) {
  console.error(`The reader string didn't work: ${(error as Error).message}`);
  process.exit(1);
}

if (process.argv.includes("--dry-run")) {
  console.log("Dry run: not uploading the secret.");
  process.exit(0);
}

// Wrangler reads the secret from standard input when it isn't a terminal.
const result = spawnSync("npx", ["wrangler", "secret", "put", "DATABASE_URL"], {
  input: readerUrl.toString(),
  stdio: ["pipe", "inherit", "inherit"],
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
