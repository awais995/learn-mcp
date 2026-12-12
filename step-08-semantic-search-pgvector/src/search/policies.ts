import type { Db } from "../db/client";
import { vectorLiteral } from "../embeddings/model.ts";

// The nearest policy passages to a question, for ONE company.
//
// Call it inside forTenant(ctx, ...), never with any other connection: the
// transaction has the company set, so row-level security already hides
// every other company's passages, and the WHERE org_id = $1 below is the
// second lock on the same door (the query check runs this function as the
// owner, who bypasses RLS, to prove the filter is there too).
//
// Only passages embedded with the same model as the question are compared:
// a bge-m3 vector and a test vector have 1,024 numbers each but mean
// different things, so their distance would be noise.

export type PassageHit = {
  document_id: string;
  title: string;
  file_name: string;
  line: number;
  content: string;
  similarity: number;
};

// <=> is pgvector's cosine distance (0 = same direction, 2 = opposite);
// 1 - distance is the similarity people usually quote. ORDER BY the
// distance itself, not the similarity, so the HNSW index (0013) can be used.
// Exported so scripts/explain-search.ts can EXPLAIN exactly this query.
export const POLICY_SEARCH_SQL = `SELECT p.document_id, d.title, d.file_name, p.line, p.content,
            (1 - (p.embedding <=> $2::vector))::float8 AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`;

// If the planner uses the HNSW index, keep walking it until LIMIT rows of
// THIS company are found, in exact distance order (pgvector 0.8; see
// migration 0013). Without it the index returns the 40 nearest rows of all
// companies and the org_id filter can leave fewer than three. Set for this
// transaction only.
export async function useIterativeScan(db: Db): Promise<void> {
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
}

export async function nearestPassages(db: Db, orgId: string, vector: number[], model: string, limit = 3): Promise<PassageHit[]> {
  await useIterativeScan(db);
  const { rows } = await db.query<PassageHit>(POLICY_SEARCH_SQL, [orgId, vectorLiteral(vector), model, limit]);
  return rows;
}

// Which models this company's passages were embedded with, and how many.
// Used only when a search finds nothing, to tell "no policies loaded" apart
// from "loaded with another model, re-run npm run embed".
export async function passageModels(db: Db, orgId: string): Promise<{ model: string; passages: number }[]> {
  const { rows } = await db.query<{ model: string; passages: number }>(
    `SELECT embedding_model AS model, count(*)::int AS passages
       FROM policy_passages WHERE org_id = $1
      GROUP BY embedding_model ORDER BY embedding_model`,
    [orgId],
  );
  return rows;
}
