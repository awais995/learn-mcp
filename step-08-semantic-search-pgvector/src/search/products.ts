import type { Db } from "../db/client";
import { vectorLiteral } from "../embeddings/model.ts";
import { useIterativeScan } from "./policies.ts";

// The company's products whose descriptions are nearest in meaning to a
// request ("something to keep hands clean in the kitchen"), for ONE
// company. Same rules as nearestPassages: call it inside forTenant(ctx, ...),
// filter by org_id as well as RLS, and compare only vectors from the same
// model. Products with no description (or not yet embedded) are skipped.

export type ProductHit = {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
};

export async function nearestProducts(db: Db, orgId: string, vector: number[], model: string, limit: number): Promise<ProductHit[]> {
  await useIterativeScan(db);
  const { rows } = await db.query<ProductHit>(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
            (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, vectorLiteral(vector), model, limit],
  );
  return rows;
}

// How many of the company's products are searchable, by model, so an empty
// answer can say why (nothing embedded yet, or embedded with another model).
export async function productModels(db: Db, orgId: string): Promise<{ model: string; products: number }[]> {
  const { rows } = await db.query<{ model: string; products: number }>(
    `SELECT description_model AS model, count(*)::int AS products
       FROM products WHERE org_id = $1 AND description_model IS NOT NULL
      GROUP BY description_model ORDER BY description_model`,
    [orgId],
  );
  return rows;
}
