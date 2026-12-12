// The embedding model's facts, its check, the test embedder, and the
// splitter that turns a policy document into passages. No imports and no
// bindings, so the Worker (src/embeddings/embed.ts) and the Node scripts on
// your machine (scripts/embed.ts) share exactly this code: a passage loaded
// by the script and a question embedded by the Worker go through the same
// rules.

// bge-m3, an open-weight model from BAAI, run on Workers AI. Its model card
// gives 1,024 dimensions; Cloudflare's model page doesn't list them, so we
// check every vector rather than trust a number (book field guide F4).
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

// The stand-in for tests and CI: a word list, not a model (below).
export const TEST_MODEL = "test-lexicon-v1";

// Which embedder to use, by the EMBEDDINGS setting: "workers-ai" or "test".
export type EmbedderName = "workers-ai" | "test";
export function embedderName(value: string | undefined): EmbedderName {
  if (value === "workers-ai" || value === "test") return value;
  throw new Error(`EMBEDDINGS must be "workers-ai" or "test", not ${JSON.stringify(value)}.`);
}
// The name stored with every embedding, so vectors from two models are never
// compared: a search reads only rows whose embedding_model matches.
export function modelName(embedder: EmbedderName): string {
  return embedder === "test" ? TEST_MODEL : WORKERS_AI_MODEL;
}

// Fail loudly, never store or search with a vector we can't trust: the
// wrong count, the wrong length, or a number that isn't a number.
export function checkVectors(vectors: unknown, expectedCount: number, source: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`${source} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} texts.`);
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      throw new Error(
        `${source} returned a vector of ${Array.isArray(vector) ? vector.length : "no"} numbers for text ${i + 1}; ` +
          `this server stores exactly ${DIMENSIONS} (vector(${DIMENSIONS}) in migration 0011).`,
      );
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${source} returned a vector with something other than numbers for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

// pgvector's text form, "[0.1,0.2,...]", sent as a parameter and cast with
// $1::vector. Never pasted into SQL text.
export function vectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// ---------------------------------------------------------------------------
// The test embedder (field guide F4's "test-lexicon-v1"). Words that mean the
// same thing in a sales policy are mapped to one shared position, so
// "knock 15% off" lands near "discount of up to 15 percent", which plain word
// matching would miss. Every other word lands on a position computed from its
// letters. The result is the same every time, on every machine, with no
// network, so tests and CI can check the wiring (the right company, the
// citation, the threshold), not how good a real model is. Prompt 7 measures
// bge-m3 itself.
// ---------------------------------------------------------------------------

const CONCEPTS: string[][] = [
  ["discount", "discounts", "off", "reduction", "markdown", "cheaper", "rebate", "deal"],
  ["percent", "percentage", "%"],
  ["new", "first", "firsttime", "newcomer"],
  ["customer", "customers", "client", "clients", "buyer", "buyers", "account", "accounts"],
  ["return", "returns", "returned", "refund", "refunds", "refunded", "exchange", "exchanges", "back"],
  ["opened", "open", "unsealed", "used", "unboxed"],
  ["damaged", "broken", "faulty", "defective", "wrong"],
  ["days", "day", "week", "weeks", "within"],
  ["credit", "terms", "later", "invoice", "invoices", "net", "owe", "owed"],
  ["pay", "payment", "payments", "paid", "settle", "due"],
  ["late", "overdue", "unpaid", "behind"],
  ["limit", "limits", "maximum", "max", "cap", "most", "allowed"],
  ["approve", "approval", "approved", "approves", "manager", "sign", "authorise", "authorize"],
  ["bulk", "large", "volume", "quantity", "big"],
  ["order", "orders", "purchase", "purchases", "po"],
  ["receipt", "receipts", "proof"],
  ["shipping", "delivery", "deliver", "courier", "freight"],
];
const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "for", "in", "on", "at", "by", "is", "are", "be", "can", "i", "we",
  "our", "you", "your", "it", "its", "with", "if", "do", "does", "what", "how", "may", "any", "up", "that", "this",
  "than", "from", "as", "who", "give", "get", "into", "need", "must", "not", "no",
]);
const CONCEPT_OF = new Map<string, number>();
CONCEPTS.forEach((words, index) => words.forEach((word) => CONCEPT_OF.set(word, index)));

// Words, lower case; a number on its own is kept ("15"), so amounts count
// for something, though no embedder really understands them.
function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z]+|\d+|%/g) ?? []).filter((word) => !STOP_WORDS.has(word));
}

// A stable position for a word that isn't in the list (FNV-1a over its
// letters), after the positions the concepts use.
function hashedPosition(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return CONCEPTS.length + ((hash >>> 0) % (DIMENSIONS - CONCEPTS.length));
}

export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const vector = new Array<number>(DIMENSIONS).fill(0);
    for (const word of words(text)) vector[CONCEPT_OF.get(word) ?? hashedPosition(word)]! += 1;
    // Unit length, like a real model's output. An empty text (only stop
    // words) stays all zeros, which pgvector's cosine distance turns into
    // "no similarity" rather than a match.
    const length = Math.hypot(...vector);
    return length === 0 ? vector : vector.map((n) => n / length);
  });
}

// ---------------------------------------------------------------------------
// Passages: one per numbered rule, with the line it starts on.
// ---------------------------------------------------------------------------

export type ParsedDocument = {
  title: string;
  passages: { line: number; content: string }[];
};

// A policy document is Markdown: a "# Title" line, any lines of prose, then
// numbered rules ("1. ...", "2. ..."). A rule may continue on the lines that
// follow it until a blank line or the next rule. Line numbers count every
// line of the file, title and blank lines included, starting at 1, so a
// citation points at the line a person sees when they open the file.
export function parsePolicyDocument(text: string): ParsedDocument {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const title = /^#\s+(.+)$/.exec(lines[0]?.trim() ?? "")?.[1]?.trim();
  if (!title) throw new Error('A policy document starts with a title line, such as "# Discounts".');

  const passages: ParsedDocument["passages"] = [];
  let current: { line: number; parts: string[] } | undefined;
  const finish = () => {
    if (current) passages.push({ line: current.line, content: current.parts.join(" ") });
    current = undefined;
  };
  lines.forEach((raw, index) => {
    const text = raw.trim();
    const rule = /^\d+\.\s+(.+)$/.exec(text);
    if (rule) {
      finish();
      current = { line: index + 1, parts: [rule[1]!] };
    } else if (text === "") {
      finish();
    } else if (current) {
      current.parts.push(text);
    }
  });
  finish();
  if (passages.length === 0) throw new Error(`"${title}" has no numbered rules ("1. ...") to search.`);
  return { title, passages };
}

// A fingerprint of a text (lowercase hex SHA-256), with Web Crypto, which
// both Workers and Node have.
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
