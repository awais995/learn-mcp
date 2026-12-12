import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { parsePolicyDocument, TEST_MODEL, testEmbed } from "../src/embeddings/model";
import { LIMITS } from "../src/policies/limits";
import { replacePolicyDocument } from "../src/policies/store";
import { callTool } from "./helpers";
import { connect } from "./oauth";
import { sharedTenant } from "./tenancy/route";

// add_policy_document (step 8, prompt 6): admins only, size limits, one
// passage per rule, and a replace that happens all at once or not at all.

type Saved = { document_id: string; title: string; file: string; replaced: boolean; passages: number; lines: number[]; model: string };
type Search = { abstained: boolean; passages: { file: string; line: number; text: string }[] };

const newEmail = (who: string) => `${who}-${crypto.randomUUID()}@example.com`;
const setRole = (claims: Record<string, unknown>, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, claims.sub, claims.org_id).run();

const V1 = "# Returns\n\nOwner: Operations\n\n1. Unopened items can be returned for a full refund within 30 days.\n2. Opened items can be returned within 14 days for store credit.\n";
const V2 = "# Returns\n\nOwner: Operations\n\n1. Unopened items can be returned for a full refund within 60 days.\n";

// What the company's tables hold for one document, read as the connector.
async function stored(orgId: string, documentId: string) {
  return forTenant(sharedTenant(orgId), async (db) => {
    const { rows } = await db.query<{ line: number; content: string; embedding_model: string }>(
      "SELECT line, content, embedding_model FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
      [orgId, documentId],
    );
    return rows;
  });
}

describe("add_policy_document", () => {
  it("adds a document as one passage per rule, cited by line, and search finds it", async () => {
    const admin = await connect("Rabia", newEmail("rabia"));
    const reply = await callTool<Saved>("add_policy_document", { document_id: "returns", text: V1 }, 1, admin.accessToken);
    expect(reply.result.isError, reply.result.content?.[0]?.text).toBeFalsy();
    expect(reply.result.structuredContent).toEqual({
      document_id: "returns",
      title: "Returns",
      file: "returns.md",
      replaced: false,
      passages: 2,
      lines: [5, 6],
      model: TEST_MODEL,
    });
    const orgId = String(admin.claims.org_id);
    expect((await stored(orgId, "returns")).map((r) => r.line)).toEqual([5, 6]);

    const search = await callTool<Search>("search_sales_policy", { question: "Can a customer return an unopened item for a refund?" }, 2, admin.accessToken);
    expect(search.result.structuredContent.passages[0]).toMatchObject({ file: "returns.md", line: 5 });
  });

  it("replaces the previous version entirely: no old rule is left to cite", async () => {
    const admin = await connect("Saad", newEmail("saad"));
    const orgId = String(admin.claims.org_id);
    await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, admin.accessToken);
    const again = await callTool<Saved>("add_policy_document", { document_id: "returns", text: V2 }, 2, admin.accessToken);
    expect(again.result.structuredContent).toMatchObject({ replaced: true, passages: 1, lines: [5] });

    const rows = await stored(orgId, "returns");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toContain("60 days");
    const search = await callTool<Search>("search_sales_policy", { question: "Can opened items be returned for store credit?" }, 3, admin.accessToken);
    expect(JSON.stringify(search.result)).not.toContain("14 days");
  });

  it("is idempotent: the same document twice leaves the same rows", async () => {
    const admin = await connect("Tahir", newEmail("tahir"));
    const orgId = String(admin.claims.org_id);
    await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, admin.accessToken);
    const first = await stored(orgId, "returns");
    await callTool("add_policy_document", { document_id: "returns", text: V1 }, 2, admin.accessToken);
    expect(await stored(orgId, "returns")).toEqual(first);
  });

  it("refuses a member with a 403-style error, before anything is written", async () => {
    const { accessToken, claims } = await connect("Umar", newEmail("umar"));
    await setRole(claims, "member");
    const reply = await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("Forbidden (403)");
    expect(await stored(String(claims.org_id), "returns")).toEqual([]);
  });

  it("refuses documents that are too large, with a sentence saying how to fix it", async () => {
    const admin = await connect("Vania", newEmail("vania"));
    const orgId = String(admin.claims.org_id);
    const cases: [string, string, RegExp][] = [
      ["too many characters", `# Big\n\n1. ${"word ".repeat(LIMITS.documentChars / 5)}`, /characters, over the limit of 20,000/],
      ["too many rules", `# Many\n\n${Array.from({ length: LIMITS.passages + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`, /51 numbered rules, over the limit of 50/],
      ["one rule too long", `# Long\n\n1. Short.\n2. ${"x".repeat(LIMITS.passageChars + 1)}`, /rule on line 4 is 1001 characters/],
    ];
    let id = 1;
    for (const [label, text, message] of cases) {
      const reply = await callTool("add_policy_document", { document_id: "big", text }, id++, admin.accessToken);
      expect(reply.result.isError, label).toBe(true);
      expect(reply.result.content[0]?.text, label).toMatch(/^Document too large: /);
      expect(reply.result.content[0]?.text, label).toMatch(message);
    }
    expect(await stored(orgId, "big")).toEqual([]);
  });

  it("refuses a document with no title or no numbered rules, and a bad document_id", async () => {
    const admin = await connect("Wasim", newEmail("wasim"));
    const noTitle = await callTool("add_policy_document", { document_id: "returns", text: "1. A rule." }, 1, admin.accessToken);
    expect(noTitle.result.content[0]?.text).toMatch(/title line/);
    const noRules = await callTool("add_policy_document", { document_id: "returns", text: "# Returns\n\nJust prose." }, 2, admin.accessToken);
    expect(noRules.result.content[0]?.text).toMatch(/no numbered rules/);
    const badId = await callTool("add_policy_document", { document_id: "../Returns", text: V1 }, 3, admin.accessToken);
    expect(badId.result.isError).toBe(true);
  });

  it("refuses a new document past the per-company limit, but still lets an existing one be replaced", async () => {
    const admin = await connect("Yusra", newEmail("yusra"));
    const orgId = String(admin.claims.org_id);
    // Fill the company up to the limit directly, as the connector.
    const parsed = parsePolicyDocument("# Filler\n\n1. A rule.\n");
    await forTenant(sharedTenant(orgId), async (db) => {
      for (let i = 0; i < LIMITS.documentsPerCompany; i++) {
        await replacePolicyDocument(db, { orgId, documentId: `doc-${i}`, fileName: `doc-${i}.md`, text: `x${i}`, parsed, model: TEST_MODEL, vectors: testEmbed(["A rule."]), updatedBy: "test" });
      }
    });
    const extra = await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, admin.accessToken);
    expect(extra.result.content[0]?.text).toMatch(/already has 50 policy documents/);
    const replace = await callTool<Saved>("add_policy_document", { document_id: "doc-0", text: V1 }, 2, admin.accessToken);
    expect(replace.result.structuredContent).toMatchObject({ replaced: true });
  });

  it("only ever touches the caller's company: B's document with the same name is unchanged", async () => {
    const a = await connect("Zara", newEmail("zara"));
    const b = await connect("Asim", newEmail("asim"));
    await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, b.accessToken);
    const before = await stored(String(b.claims.org_id), "returns");
    await callTool("add_policy_document", { document_id: "returns", text: V2 }, 2, a.accessToken);
    expect(await stored(String(b.claims.org_id), "returns")).toEqual(before);
    expect(await stored(String(a.claims.org_id), "returns")).toHaveLength(1);
  });

  it("replaces in one transaction: if saving fails halfway, the old version is still there", async () => {
    const admin = await connect("Bilal", newEmail("bilal"));
    const orgId = String(admin.claims.org_id);
    await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, admin.accessToken);
    const before = await stored(orgId, "returns");
    // The delete succeeds, then the second passage breaks the 1,000-character
    // CHECK, so the transaction rolls back, delete included.
    const parsed = { title: "Returns", passages: [{ line: 5, content: "Fine." }, { line: 6, content: "x".repeat(1001) }] };
    await expect(
      forTenant(sharedTenant(orgId), (db) =>
        replacePolicyDocument(db, { orgId, documentId: "returns", fileName: "returns.md", text: "v3", parsed, model: TEST_MODEL, vectors: testEmbed(["a", "b"]), updatedBy: "test" }),
      ),
    ).rejects.toThrow();
    expect(await stored(orgId, "returns")).toEqual(before);
  });

  it("changes nothing when the embeddings model is unavailable", async () => {
    const admin = await connect("Danish", newEmail("danish"));
    const orgId = String(admin.claims.org_id);
    await callTool("add_policy_document", { document_id: "returns", text: V1 }, 1, admin.accessToken);
    const before = await stored(orgId, "returns");
    const saved = { EMBEDDINGS: env.EMBEDDINGS, AI: env.AI };
    Object.assign(env, { EMBEDDINGS: "workers-ai", AI: { run: async () => { throw new Error("down"); } } });
    try {
      const reply = await callTool("add_policy_document", { document_id: "returns", text: V2 }, 2, admin.accessToken);
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0]?.text).toContain("Nothing was changed");
    } finally {
      Object.assign(env, saved);
    }
    expect(await stored(orgId, "returns")).toEqual(before);
  });
});
