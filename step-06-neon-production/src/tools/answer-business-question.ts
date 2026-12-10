import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import { forTenant } from "../db/client";
import { answerQuestion, QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { databaseFailure, toolError } from "./errors";

// The model picks a question by name and may narrow the dates and the number
// of rows. strictObject refuses any other field, so an argument like "sql"
// or "org_id" is rejected rather than silently ignored.
const AnswerInput = z.strictObject({
  question: z
    .enum(QUESTION_NAMES)
    .describe(QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].description}`).join("\n")),
  from: z.iso.date().optional().describe("First order date to include, as YYYY-MM-DD. Leave it out to start from the first order."),
  to: z.iso.date().optional().describe("Last order date to include, as YYYY-MM-DD. Leave it out to include up to the latest order."),
  limit: z.number().int().min(1).max(25).default(10).describe("Most rows to return, from 1 to 25. Defaults to 10. A year of monthly_revenue has 12 rows, so ask for at least 12 there."),
});

const Cell = z.union([z.string(), z.number(), z.null()]);

const AnswerOutput = z.object({
  question: z.enum(QUESTION_NAMES),
  description: z.string().describe("What the answer shows."),
  period: z.object({ from: z.string().optional(), to: z.string().optional() }).describe("The dates used. Missing means no limit."),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z.array(z.record(z.string(), Cell)).describe("The answer. Money is in US dollars."),
  truncated: z.boolean().describe("True when more rows matched than limit allowed, so rows is not the full answer."),
});

export function registerAnswerBusinessQuestion(server: McpServer, caller: Caller): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the user's company's sales from the sales database, by running one of ten fixed, reviewed queries: monthly revenue, top products, top customers, revenue by category or city, average order value, how often customers order, inactive customers, price changes and unsold products. Use it whenever the user asks about sales, revenue, customers or products with numbers. Pick the question that fits best and optionally narrow the dates with from and to. It can't run other queries: if none of the ten fits, say so instead of guessing. If the result says truncated, there are more rows than you asked for: call again with a higher limit or narrower dates before giving totals or saying which is best, and never present a cut-off list as complete.",
      inputSchema: AnswerInput,
      outputSchema: AnswerOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them or fix one, then call answer_business_question again.`);
      }
      let answer: Awaited<ReturnType<typeof answerQuestion>>;
      try {
        answer = await forTenant(caller, (db) => answerQuestion(db, caller.orgId, question, { from, to }, limit));
      } catch (error) {
        return databaseFailure(`answer ${question}`, error);
      }

      const description = QUESTIONS[question].description;
      const period = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
      const text =
        answer.rows.length === 0
          ? `${description}\nNo matching sales for this company${from || to ? " in that period" : ""}. If the company has no sales data yet, it needs to be loaded first.`
          : `${description}\n${answer.rows.map((r) => answer.columns.map((c) => `${c}: ${r[c]}`).join(", ")).join("\n")}` +
            (answer.truncated
              ? `\nTruncated: only the first ${limit} rows are shown and more exist. Call again with a higher limit (up to 25) or narrower dates before treating this as the full answer.`
              : "");

      return {
        content: [{ type: "text", text }],
        structuredContent: { question, description, period, columns: answer.columns, rows: answer.rows, truncated: answer.truncated },
      };
    },
  );
}
