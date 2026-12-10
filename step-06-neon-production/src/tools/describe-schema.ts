import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import { forTenant } from "../db/client";
import { describeSchema } from "../sales/schema";
import { databaseFailure } from "./errors";

// No input at all: strictObject refuses any argument, so there is no way to
// pass a table name, a company or SQL.
const DescribeSchemaInput = z.strictObject({});

const TableDescription = z.object({
  table: z.string().describe("The table's name."),
  purpose: z.string().describe("What one row of this table is, in one sentence."),
  columns: z
    .array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() }))
    .describe("The columns, in order, with their Postgres type and whether they may be empty."),
  primaryKey: z.array(z.string()).describe("The columns that identify one row. Always starts with org_id, the company."),
  uniqueKeys: z.array(z.array(z.string())).describe("Other column sets that can't repeat within a company."),
  foreignKeys: z
    .array(z.object({ columns: z.array(z.string()), references: z.object({ table: z.string(), columns: z.array(z.string()) }) }))
    .describe("Links to other tables. Each includes org_id, so a row can only point to its own company's rows."),
  rowsInYourCompany: z.number().int().describe("How many rows the user's company has in this table."),
});

const DescribeSchemaOutput = z.object({ tables: z.array(TableDescription) });

export function registerDescribeSchema(server: McpServer, caller: Caller): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database's design: its five tables (categories, customers, products, orders, order_items), their columns, primary keys, unique keys and the foreign keys that link them, plus how many rows the user's company has in each. Use it when the user asks how the data is organized, what a table holds, how tables relate, or why the design is normalized. To answer a business question with numbers, use answer_business_question instead.",
      inputSchema: DescribeSchemaInput,
      outputSchema: DescribeSchemaOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let tables: Awaited<ReturnType<typeof describeSchema>>;
      try {
        tables = await forTenant(caller, (db) => describeSchema(db, caller.orgId));
      } catch (error) {
        return databaseFailure("describe the sales database", error);
      }
      const lines = tables.map((t) => {
        const links = t.foreignKeys.map((fk) => `${fk.columns.join(", ")} → ${fk.references.table}`).join("; ");
        return `- ${t.table} (${t.rowsInYourCompany} rows): ${t.purpose} Key: ${t.primaryKey.join(", ")}.${links ? ` Links: ${links}.` : ""}`;
      });
      return {
        content: [{ type: "text", text: `The sales database has ${tables.length} tables:\n${lines.join("\n")}` }],
        structuredContent: { tables },
      };
    },
  );
}
