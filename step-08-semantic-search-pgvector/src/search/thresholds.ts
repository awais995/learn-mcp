import { TEST_MODEL, WORKERS_AI_MODEL } from "../embeddings/model.ts";

// How close a passage or product must be before a search returns it, as a
// cosine similarity (1 = same direction, 0 = unrelated). Below it, the
// search abstains: it returns nothing and says so, rather than handing the
// model the "least bad" match to answer from (book lesson 19.15).
//
// One number per model, because each model spreads its similarities
// differently: bge-m3 rarely scores two English sentences below 0.3 even
// when they are unrelated, while the test embedder scores unrelated texts
// near 0. Both are tuned on the retrieval question set
// (evals/retrieval.json): `npm run eval:retrieval` prints both numbers at
// every threshold from 0.20 to 0.80, so change a value here only after
// reading that table. The test value (0.35) is the one where the test
// embedder gets every off-topic question right on that set.
// bge-m3, measured 2026-12-12: off-topic questions scored up to 0.464 and
// every expected rule at least 0.710, so 0.6 sits in the middle of the gap
// (0.5 was only 0.036 above the canteen question).
export const THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.35,
  [WORKERS_AI_MODEL]: 0.6,
};

// Product descriptions are short and written differently from policy rules,
// so they keep their own numbers. The retrieval question set measures only
// the policies; these are still the starting values from prompt 2.
export const PRODUCT_THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  [WORKERS_AI_MODEL]: 0.5,
};

export function thresholdFor(model: string, kind: "policies" | "products" = "policies"): number {
  const threshold = (kind === "policies" ? THRESHOLDS : PRODUCT_THRESHOLDS)[model];
  // A model with no threshold has never been measured: refuse rather than
  // guess, so nobody ships a new model without tuning it first.
  if (threshold === undefined) throw new Error(`No search threshold for ${model}. Add one to src/search/thresholds.ts after measuring it.`);
  return threshold;
}

// An all-zero vector (a question made only of stop words, with the test
// embedder) has no direction, so it can't be near anything.
export function hasMeaning(vector: number[]): boolean {
  return vector.some((n) => n !== 0);
}

// Similarities are shown to 3 decimals: enough to compare, short in context.
export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
