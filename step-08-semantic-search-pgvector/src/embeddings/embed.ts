import { env } from "cloudflare:workers";
import { checkVectors, embedderName, modelName, testEmbed, WORKERS_AI_MODEL } from "./model";

// Turns texts into embeddings inside the Worker: a question to search with
// (search_sales_policy, find_products) and new passages (add_policy_document).
// Which embedder runs is decided by EMBEDDINGS (cloudflare.config.ts):
// "workers-ai" calls bge-m3 through the AI binding; "test" uses the word
// list in model.ts, so the tests need no network and no Cloudflare login.
//
// Always use the model name returned here, never a constant: it is stored
// with each passage, and a search compares only vectors from the same model.

export type Embeddings = { model: string; vectors: number[][] };

// Thrown when Workers AI can't embed right now, so a tool can say "try again
// shortly" instead of returning a stack trace.
export class EmbeddingUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The embeddings model is unavailable right now. Try again shortly.", { cause });
    this.name = "EmbeddingUnavailableError";
  }
}

export async function embed(texts: string[]): Promise<Embeddings> {
  const embedder = embedderName(env.EMBEDDINGS);
  if (texts.length === 0) return { model: modelName(embedder), vectors: [] };
  if (embedder === "test") {
    return { model: modelName(embedder), vectors: checkVectors(testEmbed(texts), texts.length, "the test embedder") };
  }

  let output: unknown;
  try {
    output = await env.AI.run(WORKERS_AI_MODEL, { text: texts });
  } catch (error) {
    throw new EmbeddingUnavailableError(error);
  }
  // { shape: [n, 1024], data: [[...], ...] } for a list of texts. Anything
  // else (an async request id, a query score) is not what we asked for.
  const data = (output as { data?: unknown }).data;
  return { model: modelName(embedder), vectors: checkVectors(data, texts.length, WORKERS_AI_MODEL) };
}
