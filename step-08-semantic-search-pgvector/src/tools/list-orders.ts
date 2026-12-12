import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/client";
import { InvalidCursorError, listOrders } from "../sales/orders";
import { databaseFailure, toolError } from "./errors";

// strictObject refuses any other field, so a company or SQL can't be passed.
const ListOrdersInput = z.strictObject({
  from: z.iso.date().optional().describe("First order date to include, as YYYY-MM-DD. Leave it out for no lower bound."),
  to: z.iso.date().optional().describe("Last order date to include, as YYYY-MM-DD. Leave it out for no upper bound."),
  customer: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .optional()
    .describe("Only orders from customers whose name or email contains this text (case doesn't matter), such as \"harbor\"."),
  product: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .optional()
    .describe("Only orders with at least one product whose name contains this text (case doesn't matter), such as \"toner\"."),
  cursor: z
    .string()
    .max(500)
    .optional()
    .describe("To get the next page, pass next_cursor from the previous list_orders answer, with the same filters. Leave it out for the first page."),
  limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, from 1 to 50. Defaults to 20."),
});

const OrderRow = z.object({
  order_no: z.string().describe("The order number the customer sees."),
  order_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string(),
  city: z.string().describe("The customer's city."),
  items: z.number().int().describe("How many different products are on the order."),
  units: z.number().int().describe("How many units in all."),
  total: z.number().describe("The order's total in US dollars, at the prices it was sold at."),
});

const ListOrdersOutput = z.object({
  orders: z.array(OrderRow).describe("This page of orders, newest first."),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page. null means this is the last page."),
});

export function registerListOrders(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the user's company's orders, newest first, one page at a time: order number, date, customer, city, number of products, units and total. Filter by a date range (from, to), part of a customer's name or email (customer), or part of a product name (product). If next_cursor is not null there are more orders: call again with cursor set to it and the same filters to get the next page, and don't say you've seen every order until next_cursor is null. For totals (revenue by month, product or customer) use get_sales_summary instead of adding up pages.",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, cursor, limit }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them or fix one, then call list_orders again.`);
      }
      const filters = { from, to, customer, product };
      let page: Awaited<ReturnType<typeof listOrders>>;
      try {
        page = await forTenant(ctx, (db) => listOrders(db, { orgId: ctx.orgId, userId: ctx.userId }, filters, cursor, limit));
      } catch (error) {
        if (error instanceof InvalidCursorError) {
          return toolError(`${error.message} Call list_orders again without cursor to start from the first page, or reuse the filters that cursor came with.`);
        }
        return databaseFailure("list orders", error);
      }

      const shown = page.orders.map((o) => `${o.order_no} ${o.order_date} ${o.customer} (${o.city}): ${o.items} products, ${o.units} units, $${o.total.toFixed(2)}`);
      const text =
        page.orders.length === 0
          ? cursor
            ? "No more orders."
            : "No orders match. Try wider dates or a shorter customer or product text."
          : `${page.orders.length} orders, newest first:\n${shown.join("\n")}\n` +
            (page.nextCursor ? "More orders exist: call list_orders again with cursor set to next_cursor and the same filters." : "This is the last page.");

      return {
        content: [{ type: "text", text }],
        structuredContent: { orders: page.orders, next_cursor: page.nextCursor },
      };
    },
  );
}
