import { env } from "cloudflare:workers";
import type { TenantContext } from "./context";
import { isDedicatedDatabase } from "./databases";

// The tenant router: the one place that turns a tenant context into a
// database connection string. src/db/client.ts calls it inside forTenant(),
// so tools keep calling forTenant(ctx, fn) and never learn which tier or
// database they are on.
//
//   shared      env.HYPERDRIVE: the shared Hyperdrive config, the shared
//               tables, row-level security, the company set per transaction.
//   enterprise  env[ctx.database]: that company's own Hyperdrive config and
//               Neon database. forTenant still sets the company per
//               transaction there, and the same policies apply: if the router
//               were ever wrong, row-level security would still show nothing.
//
// It fails closed: an unknown tier, a binding not on the allowlist or a
// binding missing from cloudflare.config.ts is an error, never a quiet fallback to
// the shared database.

export type TenantRoute = Pick<TenantContext, "orgId" | "tier" | "database">;

export class TenantRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantRoutingError";
  }
}

export function connectionStringFor(route: TenantRoute): string {
  if (route.tier === "shared") {
    if (route.database !== null) throw new TenantRoutingError("A shared-tier company can't name its own database");
    return env.HYPERDRIVE.connectionString;
  }
  if (route.tier === "enterprise") {
    if (!isDedicatedDatabase(route.database)) {
      throw new TenantRoutingError(`Database binding ${String(route.database)} is not on the allowlist in src/tenant/databases.ts`);
    }
    // Typed by `cf workers types`: each allowlisted name must also be a
    // Hyperdrive binding in cloudflare.config.ts, or this line doesn't compile.
    const hyperdrive: Hyperdrive | undefined = env[route.database];
    if (!hyperdrive?.connectionString) {
      throw new TenantRoutingError(`Binding ${route.database} is missing from cloudflare.config.ts`);
    }
    return hyperdrive.connectionString;
  }
  throw new TenantRoutingError(`Unknown tier ${String(route.tier)}`);
}
