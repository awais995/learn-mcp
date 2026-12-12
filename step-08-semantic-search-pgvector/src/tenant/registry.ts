import { forTenant } from "../db/client";
import type { TenantContext, Tier } from "./context";
import { isDedicatedDatabase } from "./databases";

// Reads a company's tier and database from the tenants table (migration
// 0009) in the shared database, with the company set for the transaction, so
// the connector can only ever read this company's own row.
//
// No row means the shared tier: every company starts there (TENANCY.md), and
// an operator moves one with scripts/set-tenant-tier.ts. A row that names a
// database not on the allowlist is refused rather than routed.
export async function tierOf(orgId: string): Promise<Pick<TenantContext, "tier" | "database">> {
  const { rows } = await forTenant({ orgId, tier: "shared", database: null }, (db) =>
    db.query<{ tier: string; database_binding: string | null }>(
      "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
      [orgId],
    ),
  );
  const row = rows[0];
  if (!row || row.tier === "shared") return { tier: "shared", database: null };
  if (row.tier === "enterprise" && isDedicatedDatabase(row.database_binding)) {
    return { tier: "enterprise" satisfies Tier, database: row.database_binding };
  }
  throw new Error(`Company ${orgId} has an unusable tenants row (tier ${row.tier}, database ${row.database_binding})`);
}
