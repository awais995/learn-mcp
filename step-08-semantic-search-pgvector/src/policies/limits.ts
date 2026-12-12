import type { ParsedDocument } from "../embeddings/model";

// How big a policy document add_policy_document accepts. Each limit keeps
// one call cheap and bounded: every passage is one embedding (Workers AI
// bills per token) and one row, and the whole document is replaced inside
// one transaction, which should stay short.
export const LIMITS = {
  documentChars: 20_000, // about 8 pages of rules
  passages: 50, // rules per document; also one Workers AI call
  passageChars: 1_000, // the policy_passages CHECK (0011)
  documentsPerCompany: 50,
} as const;

// Returns a sentence saying what is too large and how to fix it, or null.
export function sizeProblem(text: string, parsed?: ParsedDocument): string | null {
  if (text.length > LIMITS.documentChars) {
    return `The document is ${text.length.toLocaleString("en-US")} characters, over the limit of ${LIMITS.documentChars.toLocaleString("en-US")}. Split it into smaller documents (for example one per topic) and add each one separately.`;
  }
  if (!parsed) return null;
  if (parsed.passages.length > LIMITS.passages) {
    return `The document has ${parsed.passages.length} numbered rules, over the limit of ${LIMITS.passages}. Split it into smaller documents and add each one separately.`;
  }
  const long = parsed.passages.find((p) => p.content.length > LIMITS.passageChars);
  if (long) {
    return `The rule on line ${long.line} is ${long.content.length} characters, over the limit of ${LIMITS.passageChars} for one rule. Split it into shorter numbered rules.`;
  }
  return null;
}
