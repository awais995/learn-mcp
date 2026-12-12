import { describe, expect, it } from "vitest";
import { DIMENSIONS, vectorLiteral } from "../src/embeddings/model";
import { POLICY_SEARCH_SQL, useIterativeScan } from "../src/search/policies";
import { withOwnerDb } from "./owner-db";

// The HNSW index (migration 0013) and the trap it sets in a table shared by
// many companies. The index returns the nearest vectors of ANY company and
// the org_id filter runs afterwards, so a company whose passages are not
// among them gets fewer than three results, or none. Iterative index scans
// (pgvector 0.8, set by useIterativeScan) keep walking the index until the
// company's own three are found.
//
// Everything runs in one owner transaction that is rolled back, so nothing
// stays behind. The owner drops the (org_id, embedding_model) index inside
// it and turns off the other plans, so the planner must use HNSW even at
// this tiny size.

// Same numbers on every run: a small linear congruential generator.
let seed = 42;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31 - 0.5) * 0.1;
// Mostly the question's direction (dimension 0) with a little noise, or
// (mine) mostly noise: further from the question, but the best this
// company has.
const vector = (towardsQuestion: number) => Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? towardsQuestion : 0) + noise());
const unit0 = Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));

describe("the HNSW index", () => {
  it("exists for passages and product descriptions, built for cosine distance", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('policy_passages_embedding_hnsw', 'products_description_embedding_hnsw') ORDER BY 1",
      ),
    );
    expect(rows.map((r) => r.indexname)).toEqual(["policy_passages_embedding_hnsw", "products_description_embedding_hnsw"]);
    for (const row of rows) expect(row.indexdef).toMatch(/USING hnsw .*vector_cosine_ops/);
  });

  it("finds all three of a company's passages only with iterative scans on", async () => {
    const me = `org_hnsw_${crypto.randomUUID()}`;
    const question = vectorLiteral(unit0);
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        // 200 passages of other companies, all close to the question...
        for (let c = 0; c < 10; c++) {
          const org = `org_hnsw_other_${c}_${crypto.randomUUID()}`;
          await db.query("INSERT INTO policy_documents (org_id, document_id, title, file_name, content_sha256, updated_by) VALUES ($1, 'd', 'D', 'd.md', repeat('0', 64), 't')", [org]);
          for (let l = 1; l <= 20; l++) {
            await db.query(
              "INSERT INTO policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model) VALUES ($1, 'd', $2, 'x', repeat('0', 64), $3::vector, 'm')",
              [org, l, vectorLiteral(vector(1))],
            );
          }
        }
        // ...and three of mine, further away (but still the best of mine).
        await db.query("INSERT INTO policy_documents (org_id, document_id, title, file_name, content_sha256, updated_by) VALUES ($1, 'd', 'Mine', 'mine.md', repeat('0', 64), 't')", [me]);
        for (let l = 1; l <= 3; l++) {
          const v = vector(0);
          await db.query(
            "INSERT INTO policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model) VALUES ($1, 'd', $2, 'mine', repeat('0', 64), $3::vector, 'm')",
            [me, l, vectorLiteral(v)],
          );
        }
        // Make the planner use HNSW, as it would on a big table.
        await db.query("DROP INDEX policy_passages_company_model");
        await db.query("SET LOCAL enable_seqscan = off");
        await db.query("SET LOCAL enable_bitmapscan = off");
        await db.query("SET LOCAL enable_sort = off");
        const plan = await db.query<{ "QUERY PLAN": string }>(`EXPLAIN ${POLICY_SEARCH_SQL}`, [me, question, "m", 3]);
        expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("policy_passages_embedding_hnsw");

        await db.query("SET LOCAL hnsw.iterative_scan = off");
        const without = await db.query(POLICY_SEARCH_SQL, [me, question, "m", 3]);
        expect(without.rows.length).toBeLessThan(3); // the trap

        await useIterativeScan(db);
        const withIt = await db.query<{ line: number; file_name: string }>(POLICY_SEARCH_SQL, [me, question, "m", 3]);
        expect(withIt.rows.map((r) => r.line).sort()).toEqual([1, 2, 3]);
        expect(withIt.rows.every((r) => r.file_name === "mine.md")).toBe(true);
      } finally {
        await db.query("ROLLBACK");
      }
    });
  }, 60_000);
});
