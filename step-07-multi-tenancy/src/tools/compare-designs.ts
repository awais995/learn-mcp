import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/client";
import { COMPARISON_NAMES, compareDesigns, comparisonDescription } from "../sales/compare";
import { databaseFailure } from "./errors";

const CompareInput = z.strictObject({
  question: z
    .enum(COMPARISON_NAMES)
    .describe(COMPARISON_NAMES.map((name) => `${name}: ${comparisonDescription(name)}`).join("\n")),
});

const Value = z.union([z.string(), z.number(), z.null()]);

const CompareOutput = z.object({
  question: z.enum(COMPARISON_NAMES),
  keyColumn: z.string().describe("The column that lines the two answers up."),
  valueColumn: z.string().describe("The column being compared."),
  flat: z.array(z.record(z.string(), Value)).describe("The answer from the old flat spreadsheet (staging.flat_sales)."),
  normalized: z.array(z.record(z.string(), Value)).describe("The answer from the normalized tables."),
  differences: z
    .array(z.object({ key: z.string(), flat: Value, normalized: Value }))
    .describe("Only the keys where the two answers differ. null means missing on that side."),
  flatRows: z.number().int().describe("How many spreadsheet rows the company has."),
  unreadableFlatRows: z.number().int().describe("Spreadsheet rows with several values in one cell, which can't be added up."),
  why: z.string().describe("Which anomaly or normal form explains the differences."),
});

export function registerCompareDesigns(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Ask the same question of the old flat sales spreadsheet and of the normalized tables, and show where the answers differ and which anomaly or normal form explains it. Questions: revenue_total, revenue_by_category, customer_cities, top_customers. Use it when the user asks why the data was normalized, why the old spreadsheet gave wrong or inconsistent answers (such as a customer with two cities), or what normalization fixed. For ordinary sales questions, use answer_business_question.",
      inputSchema: CompareInput,
      outputSchema: CompareOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      let result: Awaited<ReturnType<typeof compareDesigns>>;
      try {
        result = await forTenant(ctx, (db) => compareDesigns(db, ctx.orgId, question));
      } catch (error) {
        return databaseFailure(`compare the designs for ${question}`, error);
      }

      let text: string;
      if (result.flatRows === 0) {
        text = "This company has no old spreadsheet loaded, so there is nothing to compare. The normalized answer is included.";
      } else if (result.differences.length === 0) {
        text = `The spreadsheet and the normalized tables agree on ${question}.`;
      } else {
        const lines = result.differences.map(
          (d) => `- ${d.key}: spreadsheet ${d.flat ?? "(missing)"}, normalized ${d.normalized ?? "(missing)"}`,
        );
        text = `The answers differ for ${result.differences.length} ${result.keyColumn}(s):\n${lines.join("\n")}\nWhy: ${result.why}`;
        if (result.unreadableFlatRows > 0) {
          text += `\n${result.unreadableFlatRows} of ${result.flatRows} spreadsheet rows hold several products in one cell and couldn't be added up.`;
        }
      }
      return { content: [{ type: "text", text }], structuredContent: { question, ...result } };
    },
  );
}
