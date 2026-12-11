// Moves a company between tiers by writing its row in the tenants table
// (migration 0009) in the SHARED database. Run by an operator, never by a
// tool: no MCP tool can change where a company's data lives.
//
//   npm run neon:tenant:dev -- <company ID> enterprise HYPERDRIVE_ENTERPRISE
//   npm run neon:tenant:step07 -- <company ID> enterprise HYPERDRIVE_ENTERPRISE
//   npm run neon:tenant:step07 -- <company ID> shared
//
// It refuses to move a company that already has business rows in the
// database it is leaving: this step doesn't copy data between tiers, and a
// silent move would make the company's orders "disappear". Move a new,
// empty company, then seed it (scripts/seed-my-company.ts follows the tier).

import { Client } from "pg";
import { DEDICATED_DATABASES, isDedicatedDatabase } from "../src/tenant/databases.ts";
import { inTenant } from "./tenant.ts";

const [orgId, tier, binding] = process.argv.slice(2);
const usage = `Usage: npm run neon:tenant:<dev|step07> -- <company ID> shared
       npm run neon:tenant:<dev|step07> -- <company ID> enterprise <${DEDICATED_DATABASES.join("|")}>`;

async function countOrders(url: string, company: string): Promise<number> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error(`connection error: ${error.message}`));
  await client.connect();
  try {
    return await inTenant(client, company, async () => {
      const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company]);
      return rows[0]?.n ?? 0;
    });
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const sharedUrl = process.env.MIGRATION_DATABASE_URL;
  if (!orgId || !sharedUrl || (tier !== "shared" && tier !== "enterprise")) throw new Error(usage);
  if (tier === "enterprise" && !isDedicatedDatabase(binding)) throw new Error(usage);
  if (tier === "shared" && binding) throw new Error(usage);

  const client = new Client({ connectionString: sharedUrl });
  client.on("error", (error) => console.error(`connection error: ${error.message}`));
  await client.connect();
  try {
    const current = await inTenant(client, orgId, async () => {
      const { rows } = await client.query<{ tier: string; database_binding: string | null }>(
        "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
        [orgId],
      );
      return rows[0] ?? { tier: "shared", database_binding: null };
    });
    const target = { tier, database_binding: tier === "enterprise" ? binding! : null };
    if (current.tier === target.tier && current.database_binding === target.database_binding) {
      console.log(`Company ${orgId} is already ${tier}${binding ? ` on ${binding}` : ""}. Nothing to do.`);
      return;
    }

    // The database it would leave must hold none of its orders.
    const leavingUrl =
      current.tier === "shared" ? sharedUrl : process.env[`MIGRATION_DATABASE_URL_${current.database_binding}`];
    if (!leavingUrl) throw new Error(`MIGRATION_DATABASE_URL_${current.database_binding} is not set, so I can't check the company's old database.`);
    const left = await countOrders(leavingUrl, orgId);
    if (left > 0) {
      throw new Error(`Company ${orgId} has ${left} orders in its current database. Moving it would hide them; this step doesn't copy data between tiers.`);
    }

    await inTenant(client, orgId, () =>
      client.query(
        `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
        [orgId, target.tier, target.database_binding],
      ),
    );
    console.log(`Company ${orgId} is now ${tier}${binding ? ` on ${binding}` : ""}. Its next request is routed there.`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
