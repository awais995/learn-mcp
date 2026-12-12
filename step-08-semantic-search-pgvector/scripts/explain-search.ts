// Shows how Postgres runs search_sales_policy's query for one company, with
// EXPLAIN ANALYZE (book lesson 19.16):
//
//   npm run neon:explain:dev -- <company ID>                 shared database
//   npm run neon:explain:dev -- <company ID> --enterprise    dedicated database
//
// It connects as the connector role (stockroom_app), the role the Worker
// uses, with the strings in your git-ignored .env (the step-08-dev
// branches), so row-level security applies exactly as in the Worker. It
// runs the tool's own SQL (POLICY_SEARCH_SQL) with one of the company's own
// passages as the question, twice:
//   1. as the planner chooses, which is what the Worker gets;
//   2. with sequential and bitmap scans turned off, to show the HNSW index
//      can be used and still returns three rows (iterative scan).
// Everything runs in a transaction that is rolled back.

import { Client } from "pg";
import { POLICY_SEARCH_SQL, useIterativeScan } from "../src/search/policies.ts";
import { setTenant } from "./tenant.ts";

const [orgId] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const enterprise = process.argv.includes("--enterprise");
if (!orgId) {
  console.error("Usage: npm run neon:explain:dev -- <company ID> [--enterprise]");
  process.exit(1);
}
const variable = enterprise ? "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE" : "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const url = process.env[variable];
if (!url) {
  console.error(`Set ${variable} in .env (the connector's connection string, see .env.example).`);
  process.exit(1);
}

async function explain(client: Client, params: unknown[]): Promise<string> {
  const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS) ${POLICY_SEARCH_SQL}`, params);
  // The question vector is 1,024 numbers long; show its name instead.
  return rows.map((r) => r["QUERY PLAN"].replace(/'\[[^\]]*\]'::vector/g, "<question vector>")).join("\n");
}

async function main(): Promise<void> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error(`connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    await setTenant(client, orgId!);
    const { rows: info } = await client.query<{ version: string; passages: number; model: string | null; vector: string | null }>(
      `SELECT (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS version,
              (SELECT count(*)::int FROM policy_passages WHERE org_id = $1) AS passages,
              p.embedding_model AS model, p.embedding::text AS vector
         FROM (SELECT 1) one
         LEFT JOIN LATERAL (SELECT embedding_model, embedding FROM policy_passages WHERE org_id = $1 ORDER BY document_id, line LIMIT 1) p ON true`,
      [orgId],
    );
    const { version, passages, model, vector } = info[0]!;
    console.log(`pgvector ${version}; company ${orgId} has ${passages} passages${model ? ` (${model})` : ""}.`);
    if (!vector || !model) {
      console.log("No passages to search: run npm run embed:dev -- <folder> <company ID> first.");
      return;
    }
    const { rows: sizes } = await client.query<{ table_size: string; hnsw_size: string }>(
      `SELECT pg_size_pretty(pg_total_relation_size('policy_passages')) AS table_size,
              pg_size_pretty(pg_relation_size('policy_passages_embedding_hnsw')) AS hnsw_size`,
    );
    console.log(`policy_passages, all companies, with its indexes: ${sizes[0]!.table_size} (HNSW index ${sizes[0]!.hnsw_size}).`);

    const params = [orgId, vector, model, 3];
    await useIterativeScan(client);
    console.log("\n1. As the Worker runs it:\n");
    console.log(await explain(client, params));

    await client.query("SET LOCAL enable_seqscan = off");
    await client.query("SET LOCAL enable_bitmapscan = off");
    console.log("\n2. With sequential and bitmap scans turned off (forcing an index):\n");
    console.log(await explain(client, params));
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
