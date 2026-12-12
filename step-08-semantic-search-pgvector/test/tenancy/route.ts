import type { TenantRoute } from "../../src/tenant";

// A shared-tier route for tests that call forTenant() directly: the company,
// on the shared database. Real requests get theirs from resolveTenant().
export function sharedTenant(orgId: string): TenantRoute {
  return { orgId, tier: "shared", database: null };
}
