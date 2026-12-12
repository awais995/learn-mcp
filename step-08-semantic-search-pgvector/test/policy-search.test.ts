import { beforeAll, describe, expect, it } from "vitest";
import { inTenant } from "../scripts/tenant";
import { embed } from "../src/embeddings/embed";
import { parsePolicyDocument, testEmbed, TEST_MODEL, WORKERS_AI_MODEL } from "../src/embeddings/model";
import { replacePolicyDocument } from "../src/policies/store";
import { nearestPassages } from "../src/search/policies";
import { nearestProducts } from "../src/search/products";
import { callTool } from "./helpers";
import { connect } from "./oauth";
import { withOwnerDb } from "./owner-db";
import { embedProducts, loadDocument, loadPolicies } from "./search-data";
import { B_MARKER, B_PRODUCT, type Company, twoCompanies } from "./two-companies";

// search_sales_policy and find_products (step 8, prompt 5). Company A gets
// company-a's policies. Company B gets company-b's, filed under
// policies/zeta/, plus one extra rule that is the closest possible match to
// A's discount question and says "Zeta" in every field. If any of B's
// passages or products ever reached A, the word "Zeta" would show up in A's
// answer, so every A answer here is checked against /zeta/i.

type Passage = { document: string; file: string; line: number; text: string; similarity: number };
type PolicyAnswer = { abstained: boolean; passages: Passage[]; threshold: number; message: string };
type ProductAnswer = {
  abstained: boolean;
  products: { name: string; category: string; list_price: number; description: string; similarity: number }[];
  threshold: number;
  message: string;
};

const DISCOUNT_QUESTION = "How much discount can a new customer get on their first order?";
const ZETA_RULE = "# Zeta Secret Discounts\n\nOwner: Zeta sales\n\n1. A new Zeta customer may get up to 40% discount off their first order.\n";
const COFFEE_NEED = "something for the office coffee machine";

let a: Company;
let b: Company;

beforeAll(async () => {
  ({ a, b } = await twoCompanies());
  await loadPolicies(withOwnerDb, a.orgId, "company-a");
  await loadPolicies(withOwnerDb, b.orgId, "company-b", "zeta");
  await loadDocument(withOwnerDb, b.orgId, "zeta", "zeta-discounts", ZETA_RULE);
  // B's secret product gets a description close to A's coffee request.
  await withOwnerDb((db) =>
    inTenant(db, b.orgId, () =>
      db.query("UPDATE products SET description = $2 WHERE org_id = $1 AND name = $3", [
        b.orgId,
        "Zeta descaler for the office coffee machine, keeps the coffee machine clean.",
        B_PRODUCT,
      ]),
    ),
  );
  expect(await embedProducts(withOwnerDb, a.orgId)).toBe(14);
  expect(await embedProducts(withOwnerDb, b.orgId)).toBe(15);
}, 180_000);

describe("search_sales_policy", () => {
  it("returns A's own rule, with document, file, line and similarity", async () => {
    const reply = await callTool<PolicyAnswer>("search_sales_policy", { question: DISCOUNT_QUESTION }, 1, a.token);
    expect(reply.result.isError).toBeFalsy();
    const answer = reply.result.structuredContent;
    expect(answer.abstained).toBe(false);
    expect(answer.passages.length).toBeGreaterThanOrEqual(1);
    expect(answer.passages.length).toBeLessThanOrEqual(3);
    expect(answer.passages[0]).toMatchObject({ document: "Discounts", file: "policies/company-a/discounts.md", line: 5 });
    expect(answer.passages[0]!.text).toMatch(/15%/);
    for (const p of answer.passages) {
      expect(p.similarity).toBeGreaterThanOrEqual(answer.threshold);
      expect(p.similarity).toBeLessThanOrEqual(1);
    }
    // Nearest first.
    const sims = answer.passages.map((p) => p.similarity);
    expect([...sims].sort((x, y) => y - x)).toEqual(sims);
    // The text the model reads carries the citation too.
    expect(reply.result.content[0]!.text).toContain("(Discounts, policies/company-a/discounts.md, line 5");
  });

  it("never returns another company's passage, for any question", async () => {
    // Questions that all have a close match in B's policies.
    const questions = [
      DISCOUNT_QUESTION,
      "Zeta discount for a new customer",
      "Can a customer return an opened item for a refund?",
      "How many days of credit does a customer get?",
      "What is the credit limit?",
      "Do bulk orders get a discount?",
    ];
    let id = 1;
    for (const question of questions) {
      const reply = await callTool<PolicyAnswer>("search_sales_policy", { question }, id++, a.token);
      expect(reply.result.isError, question).toBeFalsy();
      expect(JSON.stringify(reply.result), question).not.toMatch(B_MARKER);
      for (const p of reply.result.structuredContent.passages) expect(p.file, question).toMatch(/^policies\/company-a\//);
    }
  });

  it("and B does get its own Zeta rule (so the marker is real)", async () => {
    const reply = await callTool<PolicyAnswer>("search_sales_policy", { question: DISCOUNT_QUESTION }, 1, b.token);
    const files = reply.result.structuredContent.passages.map((p) => p.file);
    expect(files).toContain("policies/zeta/zeta-discounts.md");
    expect(files.every((f) => f.startsWith("policies/zeta/"))).toBe(true);
  });

  it("abstains below the threshold: no passages, abstained true, and a message to say the policies don't cover it", async () => {
    for (const question of ["What is the capital of France?", "Who won the cricket match yesterday?"]) {
      const reply = await callTool<PolicyAnswer>("search_sales_policy", { question }, 1, a.token);
      expect(reply.result.isError, question).toBeFalsy();
      expect(reply.result.structuredContent, question).toMatchObject({ abstained: true, passages: [] });
      expect(reply.result.structuredContent.message).toMatch(/policies don't cover it/);
      expect(reply.result.content[0]!.text).toMatch(/policies don't cover it/);
    }
  });

  it("abstains on a question with no meaning to compare (only stop words)", async () => {
    const reply = await callTool<PolicyAnswer>("search_sales_policy", { question: "what is it?" }, 1, a.token);
    expect(reply.result.structuredContent).toMatchObject({ abstained: true, passages: [] });
  });

  it("abstains for a company with no policies loaded", async () => {
    const empty = await connect("Nadia", `nadia-${crypto.randomUUID()}@example.com`);
    const reply = await callTool<PolicyAnswer>("search_sales_policy", { question: DISCOUNT_QUESTION }, 1, empty.accessToken);
    expect(reply.result.structuredContent).toMatchObject({ abstained: true, passages: [] });
  });

  it("refuses to compare with passages embedded by another model, and says to re-run npm run embed", async () => {
    const other = await connect("Omar", `omar-${crypto.randomUUID()}@example.com`);
    const orgId = String(other.claims.org_id);
    const text = "# Discounts\n\n1. A new customer may get up to 15% off their first order.\n";
    const parsed = parsePolicyDocument(text);
    // Stored as if bge-m3 made it, while the tests embed questions with the test model.
    await withOwnerDb((db) =>
      inTenant(db, orgId, () =>
        replacePolicyDocument(db, {
          orgId,
          documentId: "discounts",
          fileName: "policies/x/discounts.md",
          text,
          parsed,
          model: WORKERS_AI_MODEL,
          vectors: testEmbed(parsed.passages.map((p) => p.content)),
          updatedBy: "test",
        }),
      ),
    );
    const reply = await callTool("search_sales_policy", { question: DISCOUNT_QUESTION }, 1, other.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toContain("npm run embed");
  });

  it("refuses a question that is too short or too long", async () => {
    for (const question of ["?", "x".repeat(501)]) {
      const reply = await callTool("search_sales_policy", { question }, 1, a.token);
      expect(reply.result.isError, question.slice(0, 10)).toBe(true);
    }
  });
});

describe("find_products", () => {
  it("finds A's products by what they are for, nearest first, and nothing of B's", async () => {
    const reply = await callTool<ProductAnswer>("find_products", { need: COFFEE_NEED }, 1, a.token);
    expect(reply.result.isError).toBeFalsy();
    const answer = reply.result.structuredContent;
    expect(answer.abstained).toBe(false);
    expect(answer.products[0]?.name).toBe("Coffee Beans (1 kg)");
    expect(answer.products[0]).toMatchObject({ category: expect.any(String), list_price: expect.any(Number), description: expect.stringMatching(/coffee/) });
    expect(JSON.stringify(reply.result)).not.toMatch(B_MARKER);
  });

  it("matches by meaning, not by name: a faint printer finds the toner", async () => {
    const reply = await callTool<ProductAnswer>("find_products", { need: "my laser printer prints faint and streaky pages", limit: 3 }, 1, a.token);
    expect(reply.result.structuredContent.products[0]?.name).toBe("Black Toner Cartridge");
    expect(reply.result.structuredContent.products.length).toBeLessThanOrEqual(3);
  });

  it("and B does find its own Zeta product (so the marker is real)", async () => {
    const reply = await callTool<ProductAnswer>("find_products", { need: COFFEE_NEED }, 1, b.token);
    expect(reply.result.structuredContent.products.map((p) => p.name)).toContain(B_PRODUCT);
  });

  it("abstains when nothing in the catalogue fits", async () => {
    const reply = await callTool<ProductAnswer>("find_products", { need: "a pet hamster" }, 1, a.token);
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ abstained: true, products: [] });
    expect(reply.result.structuredContent.message).toMatch(/nothing that fits/);
  });
});

describe("the query check: both searches keep their own company filter, with row-level security out of the way", () => {
  // As the owner, who bypasses RLS: only the SQL's WHERE keeps B out.
  it("nearestPassages and nearestProducts return only A's rows", async () => {
    const [question] = (await embed([DISCOUNT_QUESTION])).vectors;
    const [need] = (await embed([COFFEE_NEED])).vectors;
    const passages = await withOwnerDb((db) => nearestPassages(db, a.orgId, question!, TEST_MODEL, 50));
    const products = await withOwnerDb((db) => nearestProducts(db, a.orgId, need!, TEST_MODEL, 50));
    expect(passages).toHaveLength(18);
    expect(products).toHaveLength(14);
    expect(JSON.stringify([passages, products])).not.toMatch(B_MARKER);
  });
});
