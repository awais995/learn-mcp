// Where a company's data lives, for the owner's scripts (seed, embed): the
// same decision as the Worker's router (src/tenant/router.ts). The shared
// database's tenants table says whether the company is enterprise and, if
// so, which dedicated database it has; its owner string is then
// MIGRATION_DATABASE_URL_<BINDING> in the same .env file.

import { Client } from "pg";
import { inTenant } from "./tenant.ts";

export type CompanyDatabase = { url: string; binding: string | null };

export async function companyDatabase(orgId: string): Promise<CompanyDatabase> {
  const sharedUrl = process.env.MIGRATION_DATABASE_URL;
  if (!sharedUrl) throw new Error("MIGRATION_DATABASE_URL is not set. See .env.example.");

  const registry = new Client({ connectionString: sharedUrl });
  registry.on("error", (error) => console.error(`connection error: ${error.message}`));
  await registry.connect();
  const binding = await inTenant(registry, orgId, async () => {
    const { rows } = await registry.query<{ database_binding: string | null }>(
      "SELECT database_binding FROM tenants WHERE org_id = $1 AND tier = 'enterprise'",
      [orgId],
    );
    return rows[0]?.database_binding ?? null;
  }).finally(() => registry.end());

  const url = binding ? process.env[`MIGRATION_DATABASE_URL_${binding}`] : sharedUrl;
  if (!url) throw new Error(`Company ${orgId} is on ${binding}, but MIGRATION_DATABASE_URL_${binding} is not set in the .env file.`);
  return { url, binding };
}
