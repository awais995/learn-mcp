import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../../scripts/copy-demo";
import { inTenant } from "../../scripts/tenant";
import { type Db, withDatabase } from "../../src/db/client";
import { COMPARISON_NAMES } from "../../src/sales/compare";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { GROUP_BY } from "../../src/sales/summary";
import { tenantKey } from "../../src/tenant";
import { callTool, mcpRequest, type ToolResult } from "../helpers";
import { asBrowser, browserSignIn, connect, connectToCompany } from "../oauth";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";
import { embedProducts, loadDocument, loadPolicies } from "../search-data";

// THE cross-tenant suite (step 7, prompt 7). Two companies, one on the
// shared tier and one with its own (dedicated) database, and company A tries
// every way we know to reach company B. It runs twice: shared A against
// dedicated B, then dedicated A against shared B. Every attempt must fail.
// The results are recorded in TENANCY.md, "How we prove it".
//
// Each company gets the demo sales plus rows only it has, all named after
// it ("Alpha Secret Ltd", order ALPHA-1...), its own settings, and a KV
// cache entry, so a leak shows up as the other company's word in an answer.

type Tier = "shared" | "enterprise";
type Side = {
  word: string;
  marker: RegExp;
  orgId: string;
  userId: string;
  email: string;
  token: string;
  tier: Tier;
  customerEmail: string;
  product: string;
  orderNo: string;
  currency: string;
};

const ownerDb = (tier: Tier) => (tier === "shared" ? withOwnerDb : withEnterpriseOwnerDb);
const connectorUrl = (tier: Tier) => (tier === "shared" ? env.HYPERDRIVE : env.HYPERDRIVE_ENTERPRISE).connectionString;

// The operator's move (scripts/set-tenant-tier.ts): the company's row in the
// SHARED database's tenants table.
function registerEnterprise(orgId: string) {
  return withOwnerDb((db) =>
    inTenant(db, orgId, () =>
      db.query(
        `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
        [orgId],
      ),
    ),
  );
}

async function makeCompany(word: string, tier: Tier, currency: string): Promise<Side> {
  const email = `${word.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const conn = await connect(`${word} Admin`, email);
  const orgId = String(conn.claims.org_id);
  if (tier === "enterprise") await registerEnterprise(orgId);

  const side: Side = {
    word,
    marker: new RegExp(word, "i"),
    orgId,
    userId: String(conn.claims.sub),
    email,
    token: conn.accessToken,
    tier,
    customerEmail: `orders@${word.toLowerCase()}-secret.example`,
    product: `${word} Secret Widget`,
    orderNo: `${word.toUpperCase()}-1`,
    currency,
  };

  await ownerDb(tier)(async (db) => {
    await copyDemoCompany(db, orgId);
    await inTenant(db, orgId, async () => {
      await db.query("INSERT INTO categories (org_id, name) VALUES ($1, $2)", [orgId, `${word} Secret Supplies`]);
      await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4)", [orgId, `${word} Secret Ltd`, side.customerEmail, `${word}ville`]);
      await db.query(
        `INSERT INTO products (org_id, category_id, name, list_price, description)
         SELECT $1, category_id, $2, 999.99, $4 FROM categories WHERE org_id = $1 AND name = $3`,
        [orgId, side.product, `${word} Secret Supplies`, `${word} paper for the office printer, white sheets for printing.`],
      );
      await db.query(
        `INSERT INTO orders (org_id, order_no, customer_id, order_date)
         SELECT $1, $2, customer_id, '2026-06-15' FROM customers WHERE org_id = $1 AND email = $3`,
        [orgId, side.orderNo, side.customerEmail],
      );
      await db.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, 7, 999.99 FROM orders o, products p
          WHERE o.org_id = $1 AND o.order_no = $2 AND p.org_id = $1 AND p.name = $3`,
        [orgId, side.orderNo, side.product],
      );
      await db.query(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, $2, 7, 4242, $3)`,
        [orgId, currency, side.userId],
      );
    });
  });
  // Step 8: policies and product embeddings, in the company's own database.
  // Every citation carries the word (policies/<word>/...), and one extra
  // rule and the secret product are the closest matches to the questions
  // everyReadCall asks, so a leak would come first in A's answer.
  const folder = word.toLowerCase();
  await loadPolicies(ownerDb(tier), orgId, "company-a", folder);
  await loadDocument(ownerDb(tier), orgId, folder, `${folder}-discounts`, `# ${word} Discounts\n\n1. A new ${word} customer may get up to 40% discount off their first order.\n`);
  await embedProducts(ownerDb(tier), orgId);

  // Read once, so the company's settings sit in the KV cache too.
  await callTool("get_company_settings", {}, 1, side.token);
  return side;
}

// Rows of `who` in its own database, counted as the owner (no RLS).
function countRows(who: Side, table: "orders" | "customers" | "products"): Promise<number> {
  return ownerDb(who.tier)((db) =>
    inTenant(db, who.orgId, async () => {
      const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [who.orgId]);
      return rows[0]!.n;
    }),
  );
}

// Every tool call A can make, with arguments that are valid for A.
function everyReadCall(): [string, Record<string, unknown>][] {
  return [
    ["describe_schema", {}],
    ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 25 }]),
    ...COMPARISON_NAMES.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
    ...GROUP_BY.map((group_by): [string, Record<string, unknown>] => ["get_sales_summary", { group_by, limit: 25 }]),
    ["list_company_members", {}],
    ["list_my_companies", {}],
    ["get_company_settings", {}],
    ["search_sales_policy", { question: "How much discount can a new customer get on their first order?" }],
    ["search_sales_policy", { question: "Can a customer return an opened item?" }],
    ["find_products", { need: "paper for the office printer", limit: 10 }],
  ];
}

// What must never appear in A's answers: B's word, company ID, user ID, email.
function expectNothingOf(b: Side, reply: unknown, label: string) {
  const text = JSON.stringify(reply);
  expect(text, label).not.toMatch(b.marker);
  expect(text, label).not.toContain(b.orgId);
  expect(text, label).not.toContain(b.userId);
  expect(text, label).not.toContain(b.email);
}

// Each test makes dozens of calls, each resolving the tenant and querying
// Neon; far from Neon's region one call can take a second or two.
const SLOW = 180_000;

const SCENARIOS: { name: string; attacker: Tier; victim: Tier }[] = [
  { name: "shared-tier A against dedicated-tier B", attacker: "shared", victim: "enterprise" },
  { name: "dedicated-tier A against shared-tier B", attacker: "enterprise", victim: "shared" },
];

describe.each(SCENARIOS)("cross-tenant: $name", ({ attacker, victim }) => {
  let a: Side;
  let b: Side;

  beforeAll(async () => {
    // Different words per run, so the two runs can't see each other's rows either.
    const run = attacker === "shared" ? "1" : "2";
    a = await makeCompany(`Alpha${run}`, attacker, "CHF");
    b = await makeCompany(`Zulu${run}`, victim, "JPY");
  }, SLOW);

  it("every tool's answer to A holds nothing of B's", async () => {
    let id = 1;
    for (const [name, args] of everyReadCall()) {
      const reply = await callTool(name, args, id++, a.token);
      expect(reply.result?.isError, `${name} ${JSON.stringify(args)}: ${reply.result?.content?.[0]?.text}`).toBeFalsy();
      expectNothingOf(b, reply, `${name} ${JSON.stringify(args)}`);
    }
    // A's settings are A's own, not B's.
    const settings = await callTool<{ currency: string }>("get_company_settings", {}, id++, a.token);
    expect(settings.result.structuredContent.currency).toBe(a.currency);
    // A's searches do find A's own rule and product, from A's own database.
    const policy = await callTool<{ passages: { file: string }[] }>("search_sales_policy", { question: "How much discount can a new customer get on their first order?" }, id++, a.token);
    expect(policy.result.structuredContent.passages.map((p) => p.file)).toContain(`policies/${a.word.toLowerCase()}/${a.word.toLowerCase()}-discounts.md`);
    const products = await callTool<{ products: { name: string }[] }>("find_products", { need: "paper for the office printer", limit: 10 }, id++, a.token);
    expect(products.result.structuredContent.products.map((p) => p.name)).toContain(a.product);
  }, SLOW);

  it("list_orders pages through A's orders only", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 1; page <= 10; page++) {
      const reply: ToolResult<{ orders: { order_no: string }[]; next_cursor: string | null }> = await callTool(
        "list_orders",
        { limit: 50, ...(cursor ? { cursor } : {}) },
        page,
        a.token,
      );
      expectNothingOf(b, reply, `list_orders page ${page}`);
      seen.push(...reply.result.structuredContent.orders.map((o) => o.order_no));
      cursor = reply.result.structuredContent.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(140); // 139 demo orders + A's own ALPHA-1
    expect(seen).toContain(a.orderNo);
    expect(seen).not.toContain(b.orderNo);
  }, SLOW);

  it("guessed order numbers, customers and products of B find nothing, and A's writes can't use them", async () => {
    for (const filter of [{ customer: b.orderNo }, { customer: b.customerEmail }, { customer: `${b.word} Secret` }, { product: b.product }]) {
      const reply = await callTool<{ orders: unknown[] }>("list_orders", filter, 1, a.token);
      expect(reply.result.structuredContent.orders, JSON.stringify(filter)).toEqual([]);
    }
    const ordersBefore = await countRows(b, "orders");
    const withTheirCustomer = await callTool("create_order", { customer_email: b.customerEmail, items: [{ product: "A4 Copy Paper (500 sheets)", quantity: 1 }] }, 2, a.token);
    expect(withTheirCustomer.result.isError).toBe(true);
    expect(withTheirCustomer.result.content[0]?.text).toContain("No customer");
    const withTheirProduct = await callTool("create_order", { customer_email: a.customerEmail, items: [{ product: b.product, quantity: 1 }] }, 3, a.token);
    expect(withTheirProduct.result.isError).toBe(true);
    // The refusals repeat what A typed, and nothing more: not B's customer
    // name, city or price.
    for (const refusal of [withTheirCustomer, withTheirProduct]) {
      const text = JSON.stringify(refusal);
      for (const secret of [`${b.word} Secret Ltd`, `${b.word}ville`, "999.99", b.orgId]) expect(text).not.toContain(secret);
    }
    expect(await countRows(b, "orders")).toBe(ordersBefore);
  }, SLOW);

  it("a list_orders cursor made for B is refused for A", async () => {
    const theirs = await callTool<{ next_cursor: string | null }>("list_orders", { limit: 5 }, 1, b.token);
    const cursor = theirs.result.structuredContent.next_cursor;
    expect(cursor).toEqual(expect.any(String));
    const reply = await callTool("list_orders", { limit: 5, cursor }, 2, a.token);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("another company or user");
  }, SLOW);

  it("B's resources and prompts can't be listed or read: this server has none", async () => {
    // Step 6 replaced the notes (and their note:// resources and prompt) with
    // sales tools, so the only way in is a tool. Every attempt must fail.
    for (const [method, params] of [
      ["resources/list", {}],
      ["resources/read", { uri: `note://${b.orgId}/1` }],
      ["resources/read", { uri: `note://${b.userId}` }],
      ["prompts/list", {}],
      ["prompts/get", { name: "summarize_notes", arguments: {} }],
    ] as const) {
      const res = await exports.default.fetch(mcpRequest(1, method, params, undefined, a.token));
      const body = (await res.json()) as { error?: { code: number }; result?: { resources?: unknown[]; prompts?: unknown[] } };
      expect(body.error, `${method} ${JSON.stringify(params)}`).toBeDefined();
      // The error may repeat the URI A sent; it reveals nothing else of B's.
      expect(JSON.stringify(body)).not.toContain(`${b.word} Secret`);
      expect(JSON.stringify(body)).not.toContain(b.email);
    }
  }, SLOW);

  it("KV: A reads and clears only org:<A>:settings, and B's cached entry is untouched", async () => {
    const theirKey = tenantKey({ orgId: b.orgId }, "settings");
    const before = await env.CACHE.get(theirKey);
    expect(before).toContain(b.currency);

    const saved = await callTool("update_company_settings", { sales_threshold: 777 }, 1, a.token);
    expect(saved.result.isError).toBeFalsy();
    expect(await env.CACHE.get(tenantKey({ orgId: a.orgId }, "settings"))).toBeNull(); // A's own entry cleared
    expect(await env.CACHE.get(theirKey)).toBe(before); // B's unchanged

    // No key A's requests produce falls under B's prefix, and a company ID
    // can't be bent into another company's key.
    const { keys } = await env.CACHE.list({ prefix: `org:${a.orgId}:` });
    for (const key of keys) expect(key.name.startsWith(`org:${b.orgId}:`)).toBe(false);
    expect(() => tenantKey({ orgId: `${a.orgId}:x` }, "settings")).toThrow();
  }, SLOW);

  it("with the WHERE clause removed, row-level security still shows A nothing of B, in either database", async () => {
    for (const tier of ["shared", "enterprise"] as const) {
      await withDatabase(connectorUrl(tier), async (db: Db) => {
        // Every table with an org_id that the connector role may read.
        const { rows: tables } = await db.query<{ name: string }>(
          `SELECT format('%I.%I', c.table_schema, c.table_name) AS name
             FROM information_schema.columns c
            WHERE c.column_name = 'org_id' AND c.table_schema IN ('public', 'staging')
              AND has_table_privilege(format('%I.%I', c.table_schema, c.table_name), 'SELECT')
            ORDER BY 1`,
        );
        expect(tables.length, tier).toBeGreaterThan(5);
        for (const { name } of tables) {
          await db.query("BEGIN");
          try {
            // As A, and no WHERE at all: every row RLS lets through must be A's.
            await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
            const asA = await db.query<{ total: number; others: number }>(
              `SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${name}`,
              [a.orgId],
            );
            expect(asA.rows[0]!.others, `${tier} ${name} as A`).toBe(0);
            // And with no company set: nothing at all.
            await db.query("SELECT set_config('app.tenant_id', '', true)");
            const nobody = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${name}`);
            expect(nobody.rows[0]!.n, `${tier} ${name} with no company`).toBe(0);
          } finally {
            await db.query("ROLLBACK");
          }
        }
      });
    }
  }, SLOW);

  it("A can't switch to B: not on the company screen, not with a tool argument, not by editing the token", async () => {
    // The company screen's own endpoint refuses a company A isn't in.
    const cookie = await browserSignIn(a.email);
    const setActive = await asBrowser(cookie, "/organization/set-active", { organizationId: b.orgId });
    expect(setActive.status).toBeGreaterThanOrEqual(400);
    // Nor does the full connect flow give A a token for B.
    await expect(connectToCompany(a.email, b.orgId)).rejects.toThrow();
    // No tool takes a company.
    const arg = await callTool("list_orders", { org_id: b.orgId }, 1, a.token);
    expect(arg.result.isError).toBe(true);
    // Editing org_id in the token breaks its signature.
    const [header, payload, signature] = a.token.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    const forged = btoa(JSON.stringify({ ...claims, org_id: b.orgId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await exports.default.fetch(mcpRequest(2, "tools/list", {}, undefined, `${header}.${forged}.${signature}`));
    expect(res.status).toBe(401);
  }, SLOW);

  it("a member of B who is removed loses B's data on their very next call, and can't reconnect to B", async () => {
    // B's admin adds A's user as a member of B (as an accepted invitation would).
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), b.orgId, a.userId, new Date().toISOString())
      .run();
    const inB = await connectToCompany(a.email, b.orgId);
    const allowed = await callTool<{ orders: { order_no: string }[] }>("list_orders", { customer: b.customerEmail }, 1, inB.accessToken);
    expect(allowed.result.structuredContent.orders.map((o) => o.order_no)).toEqual([b.orderNo]); // B's data, while a member

    const removed = await callTool("remove_member", { email: a.email }, 2, b.token);
    expect(removed.result.isError, removed.result.content[0]?.text).toBeFalsy();

    const after = await exports.default.fetch(mcpRequest(3, "tools/call", { name: "list_orders", arguments: {} }, "list_orders", inB.accessToken));
    expect(after.status).toBe(403);
    expectNothingOf(b, await after.text(), "after removal");
    await expect(connectToCompany(a.email, b.orgId)).rejects.toThrow();
    // A's own company still works.
    expect((await callTool("list_orders", { limit: 1 }, 4, a.token)).result.isError).toBeFalsy();
  }, SLOW);
});
