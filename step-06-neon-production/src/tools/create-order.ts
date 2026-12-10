import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import { forTenant } from "../db/client";
import { createOrder, OrderInputError } from "../sales/create-order";
import { databaseFailure, toolError } from "./errors";

// Strict: only these fields, each with tight limits. No price (the server
// copies today's list price), no company, no user, no order number.
const CreateOrderInput = z.strictObject({
  customer_email: z
    .email()
    .max(200)
    .describe("The email of an existing customer of the user's company. Ask the user if you don't know it."),
  order_date: z.iso
    .date()
    .optional()
    .describe("The order's date, as YYYY-MM-DD. Leave it out for today. Can't be in the future."),
  items: z
    .array(
      z.strictObject({
        product: z.string().trim().min(1).max(100).describe("The product's exact name, as list_orders or get_sales_summary show it."),
        quantity: z.number().int().min(1).max(1000).describe("Whole units, from 1 to 1000."),
      }),
    )
    .min(1)
    .max(20)
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
      message: "Each product may appear only once; add the quantities together instead.",
    })
    .describe("The products and quantities, 1 to 20 different products."),
});

const CreateOrderOutput = z.object({
  order_no: z.string().describe("The new order's number."),
  order_date: z.string(),
  customer: z.string(),
  items: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number().describe("Today's list price, copied onto the order. It won't change if the list price does."),
      line_total: z.number(),
    }),
  ),
  total: z.number().describe("US dollars."),
});

export function registerCreateOrder(server: McpServer, caller: Caller): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new sales order for an existing customer of the user's company: the customer's email, the products by exact name and whole quantities, and optionally the date (default today). Prices are not an input: each line gets the product's current list price, which stays on the order even if the price changes later. The order and all its lines are saved together, or not at all. Only call this when the user has clearly asked to create the order and you know the customer and products; confirm the details with the user first if anything is unclear. Calling it twice creates two orders. It can't add customers or products, or change or delete an order.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // It writes (not read-only) but only adds a new order, never changes or
      // removes existing data (not destructive). Each call makes another order
      // (not idempotent). It only touches this server's database (closed world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, order_date, items }) => {
      const today = new Date().toISOString().slice(0, 10);
      const orderDate = order_date ?? today;
      if (orderDate > today) {
        return toolError(`order_date ${orderDate} is in the future (today is ${today}, UTC). Use today's date or an earlier one, then call create_order again.`);
      }

      let created: Awaited<ReturnType<typeof createOrder>>;
      try {
        created = await forTenant(caller, (db) =>
          createOrder(db, caller.orgId, caller.userId, { customerEmail: customer_email, orderDate, items }),
        );
      } catch (error) {
        // Nothing was saved: forTenant rolled the whole order back.
        if (error instanceof OrderInputError) return toolError(`${error.message} Nothing was saved.`);
        return databaseFailure("create the order", error);
      }

      const lines = created.items.map((i) => `${i.quantity} x ${i.product} at $${i.unit_price.toFixed(2)} = $${i.line_total.toFixed(2)}`);
      return {
        content: [
          {
            type: "text",
            text: `Created order ${created.order_no} for ${created.customer} on ${created.order_date}:\n${lines.join("\n")}\nTotal: $${created.total.toFixed(2)}`,
          },
        ],
        structuredContent: created,
      };
    },
  );
}
