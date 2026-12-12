// Loads one company's sales policies for search by meaning, and embeds its
// product descriptions (book lessons 19.13 and F4):
//
//   npm run embed:dev    -- <policies folder> <company ID>   (step-08-dev, .env.dev)
//   npm run embed:step08 -- <policies folder> <company ID>   (step-08, .env.step-08)
//
// for example: npm run embed:dev -- company-a org_abc123
//
// For each policies/<folder>/*.md file it splits the text into one passage
// per numbered rule, embeds every passage, and replaces that document for
// the company, all in ONE transaction with the company set, so a failure
// halfway leaves the old version in place. Then it embeds every product
// description the company has. It follows the company's tier like the
// Worker does: an enterprise company is loaded into its own database.
//
// The embedder comes from .env.embed (git-ignored, see .env.example):
//   EMBEDDINGS=workers-ai   bge-m3 on Workers AI, through Cloudflare's REST
//                           API, with WORKERS_AI_ACCOUNT_ID and
//                           WORKERS_AI_API_TOKEN (a token with the Workers AI
//                           Read and Edit permissions, nothing else)
//   EMBEDDINGS=test         the test embedder: no network, no token
// The question a user asks is embedded by the Worker with the same model,
// and a search compares only rows of that model, so load with "workers-ai"
// for the deployed server and for `npm run dev`.
//
// The token is named WORKERS_AI_API_TOKEN on purpose, not
// CLOUDFLARE_API_TOKEN: cf uses a CLOUDFLARE_API_TOKEN it finds for
// everything, deploys included, and this token must only ever embed text.

import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Client } from "pg";
import {
  checkVectors,
  embedderName,
  modelName,
  parsePolicyDocument,
  testEmbed,
  vectorLiteral,
  WORKERS_AI_MODEL,
} from "../src/embeddings/model.ts";
import { replacePolicyDocument } from "../src/policies/store.ts";
import { companyDatabase } from "./company-database.ts";
import { inTenant } from "./tenant.ts";

const [folder, orgId] = process.argv.slice(2);
const usage = "Usage: npm run embed:<dev|step08> -- <policies folder, e.g. company-a> <company ID>";
if (!folder || !orgId || !/^[a-z0-9-]+$/.test(folder)) {
  console.error(usage);
  process.exit(1);
}

const embedder = embedderName(process.env.EMBEDDINGS);
const model = modelName(embedder);

// Workers AI's REST API, in batches. Each call is checked: the right number
// of vectors, each exactly 1,024 numbers, or the script stops.
async function embedTexts(texts: string[]): Promise<number[][]> {
  if (embedder === "test") return checkVectors(testEmbed(texts), texts.length, "the test embedder");
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) throw new Error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.embed (see .env.example).");
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += 50) {
    const batch = texts.slice(start, start + 50);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${WORKERS_AI_MODEL}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] };
    if (!response.ok || !body.success) {
      throw new Error(`Workers AI refused the request (HTTP ${response.status}): ${body.errors?.map((e) => e.message).join("; ") || "no details"}`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length, WORKERS_AI_MODEL));
  }
  return vectors;
}

async function main(): Promise<void> {
  // 1. Read and split the documents before touching the database.
  const dir = resolve(import.meta.dirname, "../policies", folder!);
  const files = readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`No .md files in policies/${folder}.`);
  const documents = files.map((file) => {
    const text = readFileSync(join(dir, file), "utf8");
    return { documentId: basename(file, ".md"), fileName: `policies/${folder}/${file}`, text, parsed: parsePolicyDocument(text) };
  });

  // 2. Embed every passage, before opening a transaction (the network call
  //    can be slow; a transaction shouldn't wait on it).
  const passages = documents.flatMap((d) => d.parsed.passages.map((p) => p.content));
  console.log(`Embedding ${passages.length} passages from ${documents.length} documents with ${model} ...`);
  const vectors = await embedTexts(passages);

  // 3. Load them into the company's own database, as that company.
  const { url, binding } = await companyDatabase(orgId!);
  console.log(`Company ${orgId} is ${binding ? `enterprise, on ${binding}` : "shared"}.`);
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error(`connection error: ${error.message}`));
  await client.connect();
  try {
    let next = 0;
    await inTenant(client, orgId!, async () => {
      for (const document of documents) {
        const count = document.parsed.passages.length;
        await replacePolicyDocument(client, {
          orgId: orgId!,
          ...document,
          model,
          vectors: vectors.slice(next, next + count),
          updatedBy: "npm run embed",
        });
        next += count;
      }
    });
    console.table(documents.map((d) => ({ document: d.fileName, title: d.parsed.title, passages: d.parsed.passages.length })));

    // 4. Product descriptions: embed each described product of this company
    //    and store the vector with its model.
    const products = await inTenant(client, orgId!, async () => {
      const { rows } = await client.query<{ product_id: number; description: string }>(
        "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
        [orgId],
      );
      return rows;
    });
    const productVectors = await embedTexts(products.map((p) => p.description));
    await inTenant(client, orgId!, async () => {
      for (const [i, product] of products.entries()) {
        await client.query(
          "UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
          [orgId, product.product_id, vectorLiteral(productVectors[i]!), model],
        );
      }
    });
    console.log(`Embedded ${products.length} product descriptions.`);
    if (products.length === 0) console.log("No described products: seed the company first (npm run neon:seed:<dev|step08>).");
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(`Stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
