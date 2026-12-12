// Embeds texts from Node, for the owner's scripts (npm run embed and
// npm run eval:retrieval). The Worker uses the AI binding instead
// (src/embeddings/embed.ts); both use the same model, so their vectors can
// be compared.
//
//   "workers-ai"  bge-m3 through Cloudflare's REST API, with
//                 WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN from the
//                 git-ignored .env.embed
//   "test"        the test embedder: no network, no token

import { checkVectors, type EmbedderName, testEmbed, WORKERS_AI_MODEL } from "../src/embeddings/model.ts";

export async function embedTexts(embedder: EmbedderName, texts: string[]): Promise<number[][]> {
  if (embedder === "test") return checkVectors(testEmbed(texts), texts.length, "the test embedder");
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) throw new Error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.embed (see .env.example).");
  // In batches of 50. Each answer is checked: the right number of vectors,
  // each exactly 1,024 numbers, or the script stops.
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
