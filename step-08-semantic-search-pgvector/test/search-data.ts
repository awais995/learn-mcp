import { inTenant } from "../scripts/tenant";
import type { Db } from "../src/db/client";
import { embed } from "../src/embeddings/embed";
import { parsePolicyDocument, vectorLiteral } from "../src/embeddings/model";
import { replacePolicyDocument } from "../src/policies/store";

// Loads policies and product embeddings for a test company, the way
// `npm run embed` does (as the owner, inside a transaction with the company
// set), but with the embedder the tests run (EMBEDDINGS=test).

type WithDb = <T>(fn: (db: Db) => Promise<T>) => Promise<T>;

// The policy files, read at build time (the Workers runtime has no file system).
const POLICY_FILES = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });

export function policyFiles(company: string): { documentId: string; text: string }[] {
  return Object.entries(POLICY_FILES)
    .filter(([path]) => path.includes(`/policies/${company}/`))
    .map(([path, text]) => ({ documentId: path.split("/").pop()!.replace(".md", ""), text }));
}

// Loads one document. folder becomes part of the file name, so a test can
// put a company's marker word into every citation it could leak.
export async function loadDocument(withDb: WithDb, orgId: string, folder: string, documentId: string, text: string): Promise<void> {
  const parsed = parsePolicyDocument(text);
  const { model, vectors } = await embed(parsed.passages.map((p) => p.content));
  await withDb((db) =>
    inTenant(db, orgId, () =>
      replacePolicyDocument(db, { orgId, documentId, fileName: `policies/${folder}/${documentId}.md`, text, parsed, model, vectors, updatedBy: "test" }),
    ),
  );
}

// Loads every document of one of the policies/ folders.
export async function loadPolicies(withDb: WithDb, orgId: string, company: string, folder = company): Promise<void> {
  for (const file of policyFiles(company)) await loadDocument(withDb, orgId, folder, file.documentId, file.text);
}

// Embeds every described product of the company.
export async function embedProducts(withDb: WithDb, orgId: string): Promise<number> {
  return withDb((db) =>
    inTenant(db, orgId, async () => {
      const { rows } = await db.query<{ product_id: number; description: string }>(
        "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
        [orgId],
      );
      const { model, vectors } = await embed(rows.map((r) => r.description));
      for (const [i, row] of rows.entries()) {
        await db.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
          orgId,
          row.product_id,
          vectorLiteral(vectors[i]!),
          model,
        ]);
      }
      return rows.length;
    }),
  );
}
