import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/client";
import { GROUP_BY, salesSummary } from "../sales/summary";
import { databaseFailure, toolError } from "./errors";

const SummaryInput = z.strictObject({
  group_by: z
    .enum(GROUP_BY)
    .describe("month: one row per month, oldest first. product: one row per product, best-selling first. customer: one row per customer, best first."),
  from: z.iso.date().optional().describe("First order date to include, as YYYY-MM-DD. Leave it out to start from the first order."),
  to: z.iso.date().optional().describe("Last order date to include, as YYYY-MM-DD. Leave it out to include up to the latest order."),
  limit: z.number().int().min(1).max(25).default(12).describe("Most rows to return, from 1 to 25. Defaults to 12, a year of months."),
});

const SummaryOutput = z.object({
  group_by: z.enum(GROUP_BY),
  period: z.object({ from: z.string().optional(), to: z.string().optional() }).describe("The dates used. Missing means no limit."),
  rows: z
    .array(
      z.object({
        group: z.string().describe("The month (YYYY-MM), product name or customer name."),
        detail: z.string().nullable().describe("The product's category or the customer's city; null for months."),
        orders: z.number().int(),
        units: z.number().int(),
        revenue: z.number().describe("US dollars."),
        share_of_revenue: z.number().describe("This row's percentage of the period's revenue."),
      }),
    )
    .describe("The groups, in the order described for group_by."),
  totals: z
    .object({
      orders: z.number().int(),
      units: z.number().int(),
      revenue: z.number(),
      groups: z.number().int().describe("How many groups there are in all, including any cut off by limit."),
    })
    .describe("For the whole period, whatever the limit."),
  truncated: z.boolean().describe("True when there are more groups than rows returned."),
});

export function registerGetSalesSummary(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total the user's company's sales for a period, grouped by month, product or customer: orders, units, revenue and each group's share of revenue, plus totals for the whole period. Use it for questions like \"revenue by month this year\", \"best-selling products in March\" or \"how much did each customer spend\". totals is always for the whole period even when rows is cut off; if truncated is true, more groups exist, so call again with a higher limit (up to 25) or narrower dates before ranking or listing them all. To see individual orders, use list_orders.",
      inputSchema: SummaryInput,
      outputSchema: SummaryOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them or fix one, then call get_sales_summary again.`);
      }
      let summary: Awaited<ReturnType<typeof salesSummary>>;
      try {
        summary = await forTenant(ctx, (db) => salesSummary(db, ctx.orgId, group_by, { from, to }, limit));
      } catch (error) {
        return databaseFailure(`summarize sales by ${group_by}`, error);
      }

      const { rows, totals, truncated } = summary;
      const period = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
      const lines = rows.map(
        (r) => `${r.group}${r.detail ? ` (${r.detail})` : ""}: $${r.revenue.toFixed(2)} (${r.share_of_revenue}%), ${r.orders} orders, ${r.units} units`,
      );
      const text =
        totals.orders === 0
          ? `No sales for this company${from || to ? " in that period" : ""}.`
          : `Sales by ${group_by}: ${totals.orders} orders, ${totals.units} units, $${totals.revenue.toFixed(2)} in all.\n${lines.join("\n")}` +
            (truncated
              ? `\nShowing ${rows.length} of ${totals.groups} ${group_by}s. Call again with a higher limit (up to 25) or narrower dates to see the rest.`
              : "");

      return {
        content: [{ type: "text", text }],
        structuredContent: { group_by, period, rows, totals, truncated },
      };
    },
  );
}
