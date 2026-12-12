// Writes one policy document and its passages. Shared by the owner's
// `npm run embed` script and, from prompt 6, add_policy_document, so both
// load a document the same way. No imports beyond model.ts, so Node can
// run it too.
//
// Call it INSIDE a transaction with the company already set (forTenant() in
// the Worker, inTenant() in the scripts): the delete and the inserts then
// succeed or fail together, and row-level security checks every row.

import { type ParsedDocument, sha256, vectorLiteral } from "../embeddings/model.ts";

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

export type PolicyDocumentInput = {
  orgId: string;
  documentId: string; // e.g. "discounts"
  fileName: string; // e.g. "discounts.md", part of every citation
  text: string; // the whole document as loaded
  parsed: ParsedDocument; // parsePolicyDocument(text)
  model: string; // the embedder's model name
  vectors: number[][]; // one per passage, same order
  updatedBy: string;
};

export async function replacePolicyDocument(db: Queryable, input: PolicyDocumentInput): Promise<void> {
  const { orgId, documentId, parsed, vectors } = input;
  if (vectors.length !== parsed.passages.length) {
    throw new Error(`${documentId}: ${parsed.passages.length} passages but ${vectors.length} embeddings.`);
  }
  // The new version replaces the old one entirely: deleting the document
  // deletes its passages (ON DELETE CASCADE), so no rule from an older
  // version can linger and be cited.
  await db.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  await db.query(
    `INSERT INTO policy_documents (org_id, document_id, title, file_name, content_sha256, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orgId, documentId, parsed.title, input.fileName, await sha256(input.text), input.updatedBy],
  );
  for (const [i, passage] of parsed.passages.entries()) {
    await db.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5, $6::vector, $7)`,
      [orgId, documentId, passage.line, passage.content, await sha256(passage.content), vectorLiteral(vectors[i]!), input.model],
    );
  }
}
