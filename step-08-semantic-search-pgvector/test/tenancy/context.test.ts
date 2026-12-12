import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveTenant } from "../../src/tenant";
import { callTool, mcpRequest } from "../helpers";
import { connect } from "../oauth";

const newEmail = (name: string) => `${name}-${crypto.randomUUID()}@example.com`;

function setRole(claims: Record<string, unknown>, role: string) {
  return env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?")
    .bind(role, claims.sub, claims.org_id)
    .run();
}

describe("resolveTenant: one context per request, from the token and the member table", () => {
  it("takes the company and user from the token and the role from the database", async () => {
    const { claims } = await connect("Nadia", newEmail("nadia"));
    const resolved = await resolveTenant(claims);
    expect(resolved).toMatchObject({
      ok: true,
      ctx: { orgId: claims.org_id, userId: claims.sub, role: "admin", tier: "shared" },
    });

    await setRole(claims, "owner");
    expect(await resolveTenant(claims)).toMatchObject({ ok: true, ctx: { role: "admin" } });
    await setRole(claims, "member");
    expect(await resolveTenant(claims)).toMatchObject({ ok: true, ctx: { role: "member" } });
  });

  it("gives each request its own id and a context no handler can change", async () => {
    const { claims } = await connect("Omar", newEmail("omar"));
    const first = await resolveTenant(claims);
    const second = await resolveTenant(claims);
    if (!first.ok || !second.ok) throw new Error("expected both to resolve");
    expect(first.ctx.requestId).not.toBe(second.ctx.requestId);
    expect(Object.isFrozen(first.ctx)).toBe(true);
  });

  it("refuses a token with no company or no user", async () => {
    expect(await resolveTenant({ sub: "someone" })).toMatchObject({ ok: false, status: 403 });
    expect(await resolveTenant({ org_id: "some-org" })).toMatchObject({ ok: false, status: 403 });
    expect(await resolveTenant({ sub: "", org_id: "" })).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a company the user doesn't belong to, even with a real user id", async () => {
    // Two real users, each in their own company. Pairing Pari's user id with
    // Qasim's company (a crafted token) must not resolve.
    const pari = await connect("Pari", newEmail("pari"));
    const qasim = await connect("Qasim", newEmail("qasim"));
    expect(await resolveTenant({ sub: pari.claims.sub, org_id: qasim.claims.org_id })).toMatchObject({
      ok: false,
      status: 403,
      message: expect.stringContaining("no longer a member"),
    });
  });
});

describe("a removed member loses access on the next call", () => {
  it("refuses every request once the membership is gone, though the token is still valid", async () => {
    const rida = await connect("Rida", newEmail("rida"));
    const before = await callTool<{ orders: unknown[] }>("list_orders", {}, 1, rida.accessToken);
    expect(before.result.isError).toBeFalsy();

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
      .bind(rida.claims.sub, rida.claims.org_id)
      .run();

    // Refused at the door: 403 before any tool runs.
    const res = await exports.default.fetch(
      mcpRequest(2, "tools/call", { name: "list_orders", arguments: {} }, "list_orders", rida.accessToken),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("no longer a member");
  });
});

describe("a demoted admin loses admin rights on the next call", () => {
  it("lets the admin in, then refuses the same token once they are a member", async () => {
    const sara = await connect("Sara", newEmail("sara"));
    const asAdmin = await callTool("list_company_members", {}, 1, sara.accessToken);
    expect(asAdmin.result.isError).toBeFalsy();

    await setRole(sara.claims, "member");

    const asMember = await callTool("list_company_members", {}, 2, sara.accessToken);
    expect(asMember.result.isError).toBe(true);
    expect(asMember.result.content[0]?.text).toContain("Forbidden (403)");
    // Membership still lets her use the company's ordinary tools.
    const orders = await callTool("list_orders", {}, 3, sara.accessToken);
    expect(orders.result.isError).toBeFalsy();
  });
});

// Valid arguments for every tool, so the only thing wrong in each call below
// is the extra field that names a company or a user.
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  describe_schema: {},
  answer_business_question: { question: "top_customers" },
  compare_designs: { question: "customer_cities" },
  list_orders: {},
  get_sales_summary: { group_by: "month" },
  create_order: { customer_email: "nobody@example.com", items: [{ product: "Anything", quantity: 1 }] },
  list_company_members: {},
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "USD" },
  invite_member: { email: "someone@example.com" },
  remove_member: { email: "someone@example.com" },
  search_sales_policy: { question: "How much discount can a new customer get?" },
  find_products: { need: "paper for the printer" },
  add_policy_document: { document_id: "returns", text: "# Returns\n\n1. Unopened items can be returned within 30 days." },
};

type ToolList = { result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }[] } };

describe("no tool takes a company or a user as input", () => {
  it("lists no tool with an org, company, tenant or user field, and every tool refuses extra fields", async () => {
    const { accessToken } = await connect("Tariq", newEmail("tariq"));
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}, undefined, accessToken));
    const { tools } = ((await res.json()) as ToolList).result;

    // Every tool is covered below; a new tool must be added to VALID_ARGS.
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      expect(fields.filter((f) => /org|company|tenant|user/i.test(f)), tool.name).toEqual([]);
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    }
  });

  it("rejects an argument that names another company or user, on every tool", async () => {
    const mine = await connect("Uzma", newEmail("uzma"));
    const theirs = await connect("Waqar", newEmail("waqar"));
    let id = 1;
    for (const [name, args] of Object.entries(VALID_ARGS)) {
      for (const extra of [{ org_id: theirs.claims.org_id }, { user_id: theirs.claims.sub }]) {
        const reply = await callTool(name, { ...args, ...extra }, id++, mine.accessToken);
        expect(reply.result.isError, `${name} with ${Object.keys(extra)[0]}`).toBe(true);
        expect(reply.result.structuredContent, name).toBeUndefined();
      }
    }
    // 24 calls, each resolving the tenant against Neon: more than the default 30s from far away.
  }, 120_000);
});
