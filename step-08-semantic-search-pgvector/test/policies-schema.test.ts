import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany, DEMO_ORG_ID } from "../scripts/copy-demo";
import { inTenant } from "../scripts/tenant";
import { type Db, forTenant, withDb } from "../src/db/client";
import type { TenantRoute } from "../src/tenant";
import { sharedTenant } from "./tenancy/route";
import { withEnterpriseOwnerDb, withOwnerDb } from "./owner-db";

// Migration 0011: pgvector, policy documents and passages, and product
// descriptions. Checks the schema itself; the search tools (prompt 5) get
// their own tests.
//
// The passages here are made up: vectors with a single 1 in one position,
// so which one is nearest to a question is obvious, with no model involved.

const DIMENSIONS = 1024;

// A unit vector pointing along one axis, as pgvector's text form "[0,1,0,...]".
function axis(index: number): string {
  const numbers = new Array<number>(DIMENSIONS).fill(0);
  numbers[index] = 1;
  return `[${numbers.join(",")}]`;
}

const SHA = "0".repeat(64);
const a = `org_test_${crypto.randomUUID()}`;
const b = `org_test_${crypto.randomUUID()}`;
const enterprise: TenantRoute = { orgId: `org_test_${crypto.randomUUID()}`, tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" };

// Loads one document with passages along the given axes, as the owner
// (what `npm run embed` will do), with the company set for the transaction.
async function loadDocument(db: Db, orgId: string, documentId: string, axes: number[]): Promise<void> {
  await inTenant(db, orgId, async () => {
    await db.query(
      `INSERT INTO policy_documents (org_id, document_id, title, file_name, content_sha256, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'test')`,
      [orgId, documentId, `Title of ${documentId}`, `${documentId}.md`, SHA],
    );
    for (const [i, index] of axes.entries()) {
      await db.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
         VALUES ($1, $2, $3, $4, $5, $6::vector, 'test-axis')`,
        [orgId, documentId, i + 4, `${orgId} rule ${i + 1}`, SHA, axis(index)],
      );
    }
  });
}

// The error code a statement fails with, or undefined if it worked.
async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

beforeAll(async () => {
  await withOwnerDb(async (db) => {
    await copyDemoCompany(db, a);
    await loadDocument(db, a, "discounts", [0, 1, 2]);
    await loadDocument(db, b, "discounts", [0, 1, 2]);
  });
  await withEnterpriseOwnerDb((db) => loadDocument(db, enterprise.orgId, "discounts", [5]));
});

describe("migration 0011", () => {
  it("turns pgvector on in every tenant database", async () => {
    const sql = "SELECT extname FROM pg_extension WHERE extname = 'vector'";
    const shared = await withOwnerDb((db) => db.query<{ extname: string }>(sql));
    const dedicated = await withEnterpriseOwnerDb((db) => db.query<{ extname: string }>(sql));
    expect(shared.rows).toEqual([{ extname: "vector" }]);
    expect(dedicated.rows).toEqual([{ extname: "vector" }]);
  });

  it("stores exactly 1,024 numbers per embedding, and refuses any other length", async () => {
    const code = await withOwnerDb((db) =>
      errorCode(
        inTenant(db, a, () =>
          db.query(
            `INSERT INTO policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
             VALUES ($1, 'discounts', 99, 'too short', $2, '[1,0,0]'::vector, 'test-axis')`,
            [a, SHA],
          ),
        ),
      ),
    );
    expect(code).toBe("22000"); // "expected 1024 dimensions, not 3"
  });

  it("keeps a passage inside its own company's document (the company is in the foreign key)", async () => {
    // b's passage can't point at a's document, even with the same name: the
    // key is (org_id, document_id), and b has no document 'refunds'.
    const code = await withOwnerDb(async (db) => {
      await loadDocument(db, a, "refunds", []);
      return errorCode(
        inTenant(db, b, () =>
          db.query(
            `INSERT INTO policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
             VALUES ($1, 'refunds', 4, 'orphan', $2, $3::vector, 'test-axis')`,
            [b, SHA, axis(0)],
          ),
        ),
      );
    });
    expect(code).toBe("23503"); // foreign key violation
  });

  it("deletes a document's passages with it", async () => {
    const left = await withOwnerDb(async (db) => {
      await loadDocument(db, a, "old-rules", [7, 8]);
      return inTenant(db, a, async () => {
        await db.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = 'old-rules'", [a]);
        const { rows } = await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'old-rules'",
          [a],
        );
        return rows[0]?.n;
      });
    });
    expect(left).toBe(0);
  });

  it("describes every demo product, and the copy of the demo company gets the descriptions too", async () => {
    const count = (orgId: string) =>
      withOwnerDb((db) =>
        inTenant(db, orgId, () =>
          db.query<{ total: number; described: number; embedded: number }>(
            `SELECT count(*)::int AS total, count(description)::int AS described, count(description_embedding)::int AS embedded
               FROM products WHERE org_id = $1`,
            [orgId],
          ),
        ),
      );
    expect((await count(DEMO_ORG_ID)).rows[0]).toEqual({ total: 14, described: 14, embedded: 0 });
    expect((await count(a)).rows[0]).toEqual({ total: 14, described: 14, embedded: 0 });
  });

  it("refuses a product embedding without the model that made it", async () => {
    const code = await withOwnerDb((db) =>
      errorCode(
        inTenant(db, a, () =>
          db.query("UPDATE products SET description_embedding = $2::vector WHERE org_id = $1", [a, axis(0)]),
        ),
      ),
    );
    expect(code).toBe("23514"); // check violation: products_embedding_with_model
  });
});

describe("the connector role and the new tables", () => {
  it("finds the nearest passage with <=>, among its own company's only", async () => {
    // A question pointing along axis 1 is nearest a's second rule. b has the
    // very same vectors, and must not appear.
    const { rows } = await forTenant(sharedTenant(a), (db) =>
      db.query<{ org_id: string; line: number; similarity: number }>(
        `SELECT org_id, line, 1 - (embedding <=> $2::vector) AS similarity
           FROM policy_passages
          WHERE org_id = $1 AND embedding_model = 'test-axis'
          ORDER BY embedding <=> $2::vector
          LIMIT 3`,
        [a, axis(1)],
      ),
    );
    expect(rows.map((row) => row.org_id)).toEqual([a, a, a]);
    expect(rows[0]).toMatchObject({ line: 5, similarity: 1 });
    expect(rows[1]?.similarity).toBe(0); // unrelated: at right angles
  });

  it("sees no other company's passages or documents even without a company filter in the SQL", async () => {
    const { rows } = await forTenant(sharedTenant(a), (db) =>
      db.query<{ org_id: string }>(
        "SELECT DISTINCT org_id FROM policy_passages UNION SELECT DISTINCT org_id FROM policy_documents",
      ),
    );
    expect(rows).toEqual([{ org_id: a }]);
  });

  it("sees nothing at all when no company is set (fails closed)", async () => {
    const { rows } = await withDb((db) =>
      db.query<{ n: number }>(
        "SELECT (SELECT count(*) FROM policy_passages) + (SELECT count(*) FROM policy_documents) AS n",
      ),
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it("may write only what add_policy_document needs (0012): no UPDATE, no direct DELETE of passages", async () => {
    const attempts = [
      "UPDATE policy_documents SET title = 'changed' WHERE org_id = $1",
      "UPDATE policy_passages SET content = 'changed' WHERE org_id = $1",
      "DELETE FROM policy_passages WHERE org_id = $1",
    ];
    for (const sql of attempts) {
      const code = await errorCode(forTenant(sharedTenant(a), (db) => db.query(sql, [a])));
      expect(code, sql).toBe("42501"); // permission denied
    }
  });

  it("can't insert a policy document for another company, even with the right to insert", async () => {
    const code = await errorCode(
      forTenant(sharedTenant(a), (db) =>
        db.query(
          "INSERT INTO policy_documents (org_id, document_id, title, file_name, content_sha256, updated_by) VALUES ($1, 'x', 'x', 'x.md', repeat('0', 64), 'x')",
          [`${a}-other`],
        ),
      ),
    );
    expect(code).toBe("42501"); // new row violates row-level security policy
  });

  it("searches the enterprise company's own database, through its own binding", async () => {
    const { rows } = await forTenant(enterprise, (db) =>
      db.query<{ org_id: string; line: number }>(
        `SELECT org_id, line FROM policy_passages
          WHERE org_id = $1 AND embedding_model = 'test-axis'
          ORDER BY embedding <=> $2::vector LIMIT 3`,
        [enterprise.orgId, axis(5)],
      ),
    );
    expect(rows).toEqual([{ org_id: enterprise.orgId, line: 4 }]);
    // And the shared database holds none of its passages.
    const shared = await withOwnerDb((db) =>
      db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [enterprise.orgId]),
    );
    expect(shared.rows[0]?.n).toBe(0);
  });
});
