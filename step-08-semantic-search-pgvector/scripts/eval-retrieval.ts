// The retrieval eval (step 8, prompt 7): how well search_sales_policy
// finds the rule that answers a question, and how well it abstains when no
// rule does. Book lessons 19.15 and 19.16.
//
//   npm run eval:retrieval                      bge-m3 (needs .env.embed)
//   npm run eval:retrieval -- --embedder test   the test embedder, no network
//   npm run eval:retrieval:ci                   the test embedder, and exit 1 if a
//                                               number drops below evals/baseline.json
//   add --threshold 0.45 to try another threshold
//
// It reads evals/retrieval.json and the policies/ files, embeds every rule
// and question with the chosen model, and ranks each company's rules for
// its own questions by cosine similarity, the same measure pgvector's <=>
// uses in src/search/policies.ts, with the same threshold
// (src/search/thresholds.ts). Nothing touches a database, so CI can run
// it with no secrets.
//
// Two numbers, over the twelve questions:
//   found in top 3        answerable questions whose expected rule is among
//                         the (up to) three passages the tool would return
//   correct abstentions   off-topic questions where the tool returns nothing
// It also compares three ways to search on the product-code questions:
// by meaning, by words (exact codes) and hybrid (codes first, then meaning).

import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { embedderName, modelName, parsePolicyDocument } from "../src/embeddings/model.ts";
import { thresholdFor } from "../src/search/thresholds.ts";
import { codesIn, mentionsCode } from "../src/search/words.ts";
import { embedTexts } from "./embedder.ts";

type Expect = { document: string; line: number } | "abstain";
type Question = { id: string; company: string; question: string; expect: Expect };
type Passage = { company: string; document: string; line: number; content: string; vector: number[] };
type Hit = { document: string; line: number; similarity: number };
type Method = "meaning" | "words" | "hybrid";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ci = args.includes("--ci");
const embedder = embedderName(flag("--embedder") ?? process.env.EMBEDDINGS ?? "workers-ai");
const model = modelName(embedder);
const threshold = flag("--threshold") !== undefined ? Number(flag("--threshold")) : thresholdFor(model);
if (!(threshold >= 0 && threshold <= 1)) throw new Error("--threshold must be a number from 0 to 1.");

const evalSet = JSON.parse(readFileSync(join(root, "evals/retrieval.json"), "utf8")) as { questions: Question[]; codes: Question[] };
const baselines = JSON.parse(readFileSync(join(root, "evals/baseline.json"), "utf8")) as Record<string, { found_in_top3: number; correct_abstentions: number } | undefined>;

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  // A zero vector has no direction: no similarity (the tool abstains on it).
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// What the tool would return for one question, by each method.
function search(method: Method, q: Question, qVector: number[], passages: Passage[]): { hits: Hit[]; ranked: Hit[] } {
  const own = passages.filter((p) => p.company === q.company); // one company only, like RLS
  const ranked = own
    .map((p) => ({ document: p.document, line: p.line, similarity: cosine(qVector, p.vector), content: p.content }))
    .sort((x, y) => y.similarity - x.similarity);
  const byMeaning = ranked.slice(0, 3).filter((h) => h.similarity >= threshold);
  const codes = codesIn(q.question);
  const byWords = codes.length === 0 ? [] : ranked.filter((h) => mentionsCode(h.content, codes)).slice(0, 3);
  const strip = (hits: typeof ranked): Hit[] => hits.map(({ document, line, similarity }) => ({ document, line, similarity }));
  if (method === "meaning") return { hits: strip(byMeaning), ranked: strip(ranked) };
  if (method === "words") return { hits: strip(byWords), ranked: strip(ranked) };
  const merged = [...byWords, ...byMeaning.filter((h) => !byWords.includes(h))].slice(0, 3);
  return { hits: strip(merged), ranked: strip(ranked) };
}

function correct(q: Question, hits: Hit[]): boolean {
  if (q.expect === "abstain") return hits.length === 0;
  const { document, line } = q.expect;
  return hits.some((h) => h.document === document && h.line === line);
}

function score(questions: Question[], results: Map<string, Hit[]>) {
  const answerable = questions.filter((q) => q.expect !== "abstain");
  const offTopic = questions.filter((q) => q.expect === "abstain");
  const ratio = (qs: Question[]) => (qs.length === 0 ? 1 : qs.filter((q) => correct(q, results.get(q.id)!)).length / qs.length);
  return { found_in_top3: ratio(answerable), correct_abstentions: ratio(offTopic), answerable: answerable.length, offTopic: offTopic.length };
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

async function main(): Promise<void> {
  // 1. Every company's rules, one passage per numbered rule.
  const companies = [...new Set([...evalSet.questions, ...evalSet.codes].map((q) => q.company))];
  const texts: Omit<Passage, "vector">[] = [];
  for (const company of companies) {
    const dir = join(root, "policies", company);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const parsed = parsePolicyDocument(readFileSync(join(dir, file), "utf8"));
      for (const p of parsed.passages) texts.push({ company, document: basename(file, ".md"), line: p.line, content: p.content });
    }
  }

  // 2. Embed rules and questions with the same model, in one go.
  const all = [...evalSet.questions, ...evalSet.codes];
  console.log(`Embedding ${texts.length} rules and ${all.length} questions with ${model} (threshold ${threshold}) ...`);
  const vectors = await embedTexts(embedder, [...texts.map((t) => t.content), ...all.map((q) => q.question)]);
  const passages: Passage[] = texts.map((t, i) => ({ ...t, vector: vectors[i]! }));
  const qVectors = new Map(all.map((q, i) => [q.id, vectors[texts.length + i]!]));

  // 3. The twelve questions, searched by meaning, as search_sales_policy does.
  const meaning = new Map<string, Hit[]>();
  const rows = evalSet.questions.map((q) => {
    const { hits, ranked } = search("meaning", q, qVectors.get(q.id)!, passages);
    meaning.set(q.id, hits);
    const expected = q.expect === "abstain" ? undefined : ranked.find((h) => h.document === (q.expect as { document: string }).document && h.line === (q.expect as { line: number }).line);
    return {
      id: q.id,
      expect: q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`,
      returned: hits.length === 0 ? "abstained" : hits.map((h) => `${h.document}:${h.line}`).join(" "),
      ok: correct(q, hits) ? "yes" : "NO",
      "best sim": ranked[0]?.similarity.toFixed(3),
      "expected sim": expected?.similarity.toFixed(3) ?? "",
      "expected rank": expected ? ranked.indexOf(expected) + 1 : "",
    };
  });
  console.table(rows);
  const result = score(evalSet.questions, meaning);
  console.log(`Found in top 3:      ${pct(result.found_in_top3)} (of ${result.answerable} answerable questions)`);
  console.log(`Correct abstentions: ${pct(result.correct_abstentions)} (of ${result.offTopic} off-topic questions)`);

  // 4. Tuning: both numbers at other thresholds, and where the gap is.
  const answerable = evalSet.questions.filter((q) => q.expect !== "abstain");
  const offTopic = evalSet.questions.filter((q) => q.expect === "abstain");
  const expectedSims = answerable.map((q) => {
    const ranked = search("meaning", q, qVectors.get(q.id)!, passages).ranked;
    const e = q.expect as { document: string; line: number };
    const i = ranked.findIndex((h) => h.document === e.document && h.line === e.line);
    return i >= 0 && i < 3 ? ranked[i]!.similarity : -1; // -1: not in the top 3 at any threshold
  });
  const offTopicBest = offTopic.map((q) => search("meaning", q, qVectors.get(q.id)!, passages).ranked[0]?.similarity ?? 0);
  const sweep = [];
  for (let t = 0.2; t <= 0.801; t += 0.05) {
    sweep.push({
      threshold: t.toFixed(2),
      "found in top 3": pct(expectedSims.filter((s) => s >= t).length / answerable.length),
      "correct abstentions": pct(offTopicBest.filter((s) => s < t).length / offTopic.length),
    });
  }
  console.log("\nAt other thresholds (same questions):");
  console.table(sweep);
  const highestOffTopic = Math.max(...offTopicBest);
  const lowestExpected = Math.min(...expectedSims.filter((s) => s >= 0));
  console.log(
    lowestExpected > highestOffTopic
      ? `Gap: off-topic questions score up to ${highestOffTopic.toFixed(3)}, expected rules at least ${lowestExpected.toFixed(3)}. Any threshold in between gets both right; the middle is ${((highestOffTopic + lowestExpected) / 2).toFixed(2)}.`
      : `No clean gap: an off-topic question scores ${highestOffTopic.toFixed(3)}, above an expected rule at ${lowestExpected.toFixed(3)}. Pick the trade-off from the table.`,
  );

  // 5. Product codes: by meaning, by words, and hybrid.
  console.log("\nProduct-code questions (company-a):");
  const methods: Method[] = ["meaning", "words", "hybrid"];
  const codeRows = evalSet.codes.map((q) => {
    const row: Record<string, string> = { id: q.id, question: q.question };
    for (const m of methods) {
      const { hits } = search(m, q, qVectors.get(q.id)!, passages);
      row[m] = `${correct(q, hits) ? "found" : "missed"} (${hits.map((h) => `${h.document}:${h.line}`).join(" ") || "abstained"})`;
    }
    return row;
  });
  console.table(codeRows);
  const summary = methods.map((m) => {
    const codeHits = new Map(evalSet.codes.map((q) => [q.id, search(m, q, qVectors.get(q.id)!, passages).hits]));
    const twelve = new Map(evalSet.questions.map((q) => [q.id, search(m, q, qVectors.get(q.id)!, passages).hits]));
    const s = score(evalSet.questions, twelve);
    return { method: m, "codes found": pct(score(evalSet.codes, codeHits).found_in_top3), "found in top 3 (12 questions)": pct(s.found_in_top3), "correct abstentions": pct(s.correct_abstentions) };
  });
  console.table(summary);

  // 6. CI: fail if either number dropped below the recorded baseline.
  if (ci) {
    const baseline = baselines[model];
    if (!baseline) throw new Error(`evals/baseline.json has no baseline for ${model}.`);
    const drops = (["found_in_top3", "correct_abstentions"] as const).filter((k) => result[k] + 1e-9 < baseline[k]);
    if (drops.length > 0) {
      for (const k of drops) console.error(`FAIL: ${k} is ${pct(result[k])}, below the baseline of ${pct(baseline[k])}.`);
      process.exitCode = 1;
    } else {
      console.log(`\nCI: no number below the baseline for ${model} (found ${pct(baseline.found_in_top3)}, abstentions ${pct(baseline.correct_abstentions)}).`);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
