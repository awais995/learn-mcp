import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { inTenant } from "../scripts/tenant";
import { forTenant } from "../src/db/client";
import { embed } from "../src/embeddings/embed";
import { checkVectors, DIMENSIONS, parsePolicyDocument, TEST_MODEL, testEmbed, vectorLiteral } from "../src/embeddings/model";
import { replacePolicyDocument } from "../src/policies/store";
import { sharedTenant } from "./tenancy/route";
import { withOwnerDb } from "./owner-db";

// The policy files, read at build time (the tests run inside the Workers
// runtime, which has no file system). The same files `npm run embed` loads.
const POLICY_FILES = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });
function policiesOf(company: string) {
  return Object.entries(POLICY_FILES)
    .filter(([path]) => path.includes(`/policies/${company}/`))
    .map(([path, text]) => ({ path: path.replace("../", ""), documentId: path.split("/").pop()!.replace(".md", ""), text }));
}

describe("parsePolicyDocument: one passage per numbered rule", () => {
  it("cites the line each rule starts on, counting the title and blank lines", () => {
    const parsed = parsePolicyDocument("# Discounts\n\nOwner: Sales manager\n\n1. First rule.\n2. Second rule\n   that goes on.\n\n3. Third rule.\n");
    expect(parsed).toEqual({
      title: "Discounts",
      passages: [
        { line: 5, content: "First rule." },
        { line: 6, content: "Second rule that goes on." },
        { line: 9, content: "Third rule." },
      ],
    });
  });

  it("counts Windows line endings the same way", () => {
    expect(parsePolicyDocument("# T\r\n\r\n1. One.\r\n2. Two.\r\n").passages.map((p) => p.line)).toEqual([3, 4]);
  });

  it("refuses a document with no title or no rules, rather than loading nothing", () => {
    expect(() => parsePolicyDocument("1. A rule with no title.")).toThrow(/title/);
    expect(() => parsePolicyDocument("# Title\n\nJust prose.")).toThrow(/no numbered rules/);
  });

  it("parses every policy file, and the two companies' discount limits differ", () => {
    for (const company of ["company-a", "company-b"]) {
      const files = policiesOf(company);
      expect(files.map((f) => f.documentId).sort()).toEqual(["credit-terms", "discounts", "returns"]);
      for (const file of files) {
        const { passages } = parsePolicyDocument(file.text);
        expect(passages.length, file.path).toBeGreaterThanOrEqual(3);
        for (const passage of passages) expect(passage.content.length, file.path).toBeLessThanOrEqual(1000);
      }
    }
    const firstRule = (company: string) =>
      parsePolicyDocument(policiesOf(company).find((f) => f.documentId === "discounts")!.text).passages[0]!.content;
    expect(firstRule("company-a")).toMatch(/up to 15% off/);
    expect(firstRule("company-b")).toMatch(/up to 10% off/);
  });
});

describe("the 1,024-number check", () => {
  const good = () => new Array<number>(DIMENSIONS).fill(0.01);

  it("accepts the right number of 1,024-number vectors", () => {
    expect(checkVectors([good(), good()], 2, "test")).toHaveLength(2);
  });

  it("fails loudly on a wrong length, a wrong count, or something that isn't a number", () => {
    expect(() => checkVectors([new Array<number>(768).fill(0)], 1, "a 768-number model")).toThrow(/768 numbers/);
    expect(() => checkVectors([good()], 2, "test")).toThrow(/1 vectors for 2 texts/);
    expect(() => checkVectors(undefined, 1, "test")).toThrow(/no vectors/);
    const bad = good();
    bad[10] = Number.NaN;
    expect(() => checkVectors([bad], 1, "test")).toThrow(/other than numbers/);
  });
});

describe("the test embedder", () => {
  it("gives the same 1,024 unit-length numbers every time, with no network", () => {
    const [first] = testEmbed(["Unopened items can be returned within 30 days."]);
    const [again] = testEmbed(["Unopened items can be returned within 30 days."]);
    expect(first).toEqual(again);
    expect(first).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...first!)).toBeCloseTo(1, 10);
  });

  it("is what embed() uses in the tests (EMBEDDINGS=test), named so it is never mixed with bge-m3", async () => {
    const { model, vectors } = await embed(["What is the returns rule?"]);
    expect(model).toBe(TEST_MODEL);
    expect(vectors[0]).toHaveLength(DIMENSIONS);
  });
});

describe("embed() with Workers AI", () => {
  // Swap the binding for a fake model that answers with the wrong length.
  const real = { EMBEDDINGS: env.EMBEDDINGS, AI: env.AI };
  afterEach(() => Object.assign(env, real));

  it("refuses vectors that aren't 1,024 numbers, before anything is stored or searched", async () => {
    Object.assign(env, {
      EMBEDDINGS: "workers-ai",
      AI: { run: async () => ({ shape: [1, 768], data: [new Array<number>(768).fill(0.1)] }) },
    });
    await expect(embed(["a question"])).rejects.toThrow(/768 numbers/);
  });

  it("returns bge-m3's vectors, named as bge-m3", async () => {
    Object.assign(env, {
      EMBEDDINGS: "workers-ai",
      AI: { run: async () => ({ shape: [1, DIMENSIONS], data: [new Array<number>(DIMENSIONS).fill(0.1)] }) },
    });
    await expect(embed(["a question"])).resolves.toMatchObject({ model: "@cf/baai/bge-m3" });
  });
});

describe("loading the policies (what npm run embed does) and searching them", () => {
  const a = `org_test_${crypto.randomUUID()}`;
  const b = `org_test_${crypto.randomUUID()}`;

  async function load(orgId: string, company: string): Promise<void> {
    await withOwnerDb((db) =>
      inTenant(db, orgId, async () => {
        for (const file of policiesOf(company)) {
          const parsed = parsePolicyDocument(file.text);
          const { model, vectors } = await embed(parsed.passages.map((p) => p.content));
          await replacePolicyDocument(db, { orgId, documentId: file.documentId, fileName: file.path, text: file.text, parsed, model, vectors, updatedBy: "test" });
        }
      }),
    );
  }

  // The nearest passage to a question, as the connector, for one company.
  async function nearest(orgId: string, question: string) {
    const { vectors } = await embed([question]);
    const { rows } = await forTenant(sharedTenant(orgId), (db) =>
      db.query<{ file_name: string; line: number; content: string }>(
        `SELECT d.file_name, p.line, p.content
           FROM policy_passages p
           JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
          WHERE p.org_id = $1 AND p.embedding_model = $3
          ORDER BY p.embedding <=> $2::vector
          LIMIT 1`,
        [orgId, vectorLiteral(vectors[0]!), TEST_MODEL],
      ),
    );
    return rows[0];
  }

  beforeAll(async () => {
    await load(a, "company-a");
    await load(b, "company-b");
  });

  it("finds a rule asked about in the user's own words, and each company gets its own rule", async () => {
    const question = "How much can I knock off for a client's first purchase?";
    expect(await nearest(a, question)).toMatchObject({ file_name: "policies/company-a/discounts.md", line: 5 });
    expect((await nearest(a, question))?.content).toMatch(/15%/);
    expect(await nearest(b, question)).toMatchObject({ file_name: "policies/company-b/discounts.md", line: 5 });
    expect((await nearest(b, question))?.content).toMatch(/10%/);
  });

  it("replaces a document on a second load instead of adding to it", async () => {
    await load(a, "company-a");
    const { rows } = await forTenant(sharedTenant(a), (db) =>
      db.query<{ documents: number; passages: number }>(
        `SELECT (SELECT count(*)::int FROM policy_documents WHERE org_id = $1) AS documents,
                (SELECT count(*)::int FROM policy_passages WHERE org_id = $1) AS passages`,
        [a],
      ),
    );
    expect(rows[0]).toEqual({ documents: 3, passages: 15 });
  });
});
