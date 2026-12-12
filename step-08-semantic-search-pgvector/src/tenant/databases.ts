// The allowlist of dedicated tenant databases: the Hyperdrive binding name
// of each enterprise company's own Neon database. No imports, so the Node.js
// scripts (scripts/migrate-all.ts, scripts/set-tenant-tier.ts) read the same
// list as the Worker.
//
// To give another company its own database: create its Neon project, add its
// binding here and in cloudflare.config.ts (bindings.hyperdrive), add its
// owner string to the .env files as MIGRATION_DATABASE_URL_<BINDING>, run the
// migrations and the connector script, then register the company with
// set-tenant-tier.
//
// The router never turns a string from the database into an env lookup
// unless the string is in this list.
export const DEDICATED_DATABASES = ["HYPERDRIVE_ENTERPRISE"] as const;

export type DedicatedDatabase = (typeof DEDICATED_DATABASES)[number];

export function isDedicatedDatabase(name: unknown): name is DedicatedDatabase {
  return typeof name === "string" && (DEDICATED_DATABASES as readonly string[]).includes(name);
}
