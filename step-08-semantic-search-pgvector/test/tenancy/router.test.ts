import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../../scripts/copy-demo";
import { inTenant } from "../../scripts/tenant";
import { connectionStringFor, DEDICATED_DATABASES, resolveTenant, TenantRoutingError } from "../../src/tenant";
import { tierOf } from "../../src/tenant/registry";
import { callTool } from "../helpers";
import { connect, type Connection } from "../oauth";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";

const newEmail = (name: string) => `${name}-${crypto.randomUUID()}@example.com`;

// The operator's move (scripts/set-tenant-tier.ts does the same): write the
// company's row in the SHARED database's tenants table.
function register(orgId: string, tier: string, binding: string | null) {
  return withOwnerDb((db) =>
    inTenant(db, orgId, () =>
      db.query(
        `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
        [orgId, tier, binding],
      ),
    ),
  );
}

function ordersIn(which: "shared" | "enterprise", orgId: string): Promise<number> {
  const run = which === "shared" ? withOwnerDb : withEnterpriseOwnerDb;
  return run((db) =>
    inTenant(db, orgId, async () => {
      const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
      return rows[0]!.n;
    }),
  );
}

describe("connectionStringFor: the router picks the database and fails closed", () => {
  it("sends a shared company to the shared Hyperdrive config", () => {
    expect(connectionStringFor({ orgId: "o", tier: "shared", database: null })).toBe(env.HYPERDRIVE.connectionString);
  });

  it("sends an enterprise company to its own Hyperdrive config", () => {
    const own = connectionStringFor({ orgId: "o", tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" });
    expect(own).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
    expect(own).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it("never falls back to the shared database on a bad route", () => {
    const bad = [
      { orgId: "o", tier: "enterprise", database: "HYPERDRIVE_SOMEONE_ELSE" },
      { orgId: "o", tier: "enterprise", database: "HYPERDRIVE" },
      { orgId: "o", tier: "enterprise", database: null },
      { orgId: "o", tier: "shared", database: "HYPERDRIVE_ENTERPRISE" },
      { orgId: "o", tier: "gold", database: null },
    ];
    for (const route of bad) {
      // Deliberately wrong shapes, as a corrupted row might give.
      expect(() => connectionStringFor(route as never), JSON.stringify(route)).toThrow(TenantRoutingError);
    }
  });

  it("has a Hyperdrive binding in cloudflare.config.ts for every allowlisted database", () => {
    for (const binding of DEDICATED_DATABASES) expect(env[binding]?.connectionString, binding).toBeTruthy();
  });
});

describe("the tenants table decides the tier", () => {
  it("puts a company with no row on the shared tier", async () => {
    const { claims } = await connect("Asma", newEmail("asma"));
    expect(await tierOf(String(claims.org_id))).toEqual({ tier: "shared", database: null });
  });

  it("puts a registered company on its own database, from its next request", async () => {
    const { claims } = await connect("Bano", newEmail("bano"));
    const orgId = String(claims.org_id);
    await register(orgId, "enterprise", "HYPERDRIVE_ENTERPRISE");
    expect(await resolveTenant(claims)).toMatchObject({ ok: true, ctx: { tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" } });
  });

  it("refuses a row that names a database off the allowlist", async () => {
    const { claims } = await connect("Chand", newEmail("chand"));
    await register(String(claims.org_id), "enterprise", "HYPERDRIVE_NOT_ALLOWED");
    await expect(tierOf(String(claims.org_id))).rejects.toThrow(/unusable tenants row/);
  });

  it("refuses a malformed row in the database itself", async () => {
    const { claims } = await connect("Dua", newEmail("dua"));
    await expect(register(String(claims.org_id), "enterprise", null)).rejects.toThrow(/tenants_binding_matches_tier/);
    await expect(register(String(claims.org_id), "shared", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow(/tenants_binding_matches_tier/);
  });

  it("lets the connector read only its own company's row", async () => {
    const a = await connect("Erum", newEmail("erum"));
    const b = await connect("Faiz", newEmail("faiz"));
    await register(String(b.claims.org_id), "enterprise", "HYPERDRIVE_ENTERPRISE");
    // Acting as A, B's row is invisible, so A stays shared.
    expect(await tierOf(String(a.claims.org_id))).toEqual({ tier: "shared", database: null });
  });
});

describe("tools reach the right database without knowing the tier", () => {
  let shared: Connection;
  let enterprise: Connection;
  let enterpriseOrg: string;

  beforeAll(async () => {
    shared = await connect("Ghazal", newEmail("ghazal"));
    enterprise = await connect("Haris", newEmail("haris"));
    enterpriseOrg = String(enterprise.claims.org_id);
    await register(enterpriseOrg, "enterprise", "HYPERDRIVE_ENTERPRISE");
    // Each company's sales live only in its own tier's database.
    await withOwnerDb((db) => copyDemoCompany(db, String(shared.claims.org_id)));
    await withEnterpriseOwnerDb((db) => copyDemoCompany(db, enterpriseOrg));
  });

  it("serves the enterprise company from its own database, and the shared one from the shared database", async () => {
    expect(await ordersIn("shared", enterpriseOrg)).toBe(0);
    const expected = await ordersIn("enterprise", enterpriseOrg);
    expect(expected).toBeGreaterThan(0);

    type Tables = { tables: { table: string; rowsInYourCompany: number }[] };
    const ent = await callTool<Tables>("describe_schema", {}, 1, enterprise.accessToken);
    expect(ent.result.structuredContent.tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(expected);

    const sh = await callTool<Tables>("describe_schema", {}, 2, shared.accessToken);
    const sharedOrders = await ordersIn("shared", String(shared.claims.org_id));
    expect(sh.result.structuredContent.tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(sharedOrders);
  });

  it("writes an enterprise company's new order to its own database only", async () => {
    const before = { shared: await ordersIn("shared", enterpriseOrg), own: await ordersIn("enterprise", enterpriseOrg) };
    const reply = await callTool(
      "create_order",
      { customer_email: "admin@brightsmile.example", items: [{ product: "Lever Arch File", quantity: 2 }] },
      3,
      enterprise.accessToken,
    );
    expect(reply.result.isError, reply.result.content[0]?.text).toBeFalsy();
    expect(await ordersIn("enterprise", enterpriseOrg)).toBe(before.own + 1);
    expect(await ordersIn("shared", enterpriseOrg)).toBe(before.shared);
  });
});

describe("the architecture rule: tools and queries don't know the tier", () => {
  const sources = {
    ...import.meta.glob("../../src/tools/*.ts", { query: "?raw", import: "default", eager: true }),
    ...import.meta.glob("../../src/sales/*.ts", { query: "?raw", import: "default", eager: true }),
  } as Record<string, string>;

  it.each(Object.keys(sources))("%s never mentions the tier, the database binding or the router", (file) => {
    const code = sources[file]!;
    expect(code).not.toMatch(/\.tier\b|\.database\b|HYPERDRIVE|connectionStringFor|tenant\/router|tenant\/databases/);
  });
});

describe("migrations run on every tenant database", () => {
  it("leaves the shared and the enterprise database on the same migrations", async () => {
    const applied = (run: typeof withOwnerDb) =>
      run(async (db) => (await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => r.name));
    const shared = await applied(withOwnerDb);
    expect(shared).toContain("0009_tenants.sql");
    expect(await applied(withEnterpriseOwnerDb)).toEqual(shared);
  });
});
