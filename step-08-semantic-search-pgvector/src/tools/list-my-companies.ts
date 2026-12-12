import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listMyCompanies, MyCompany } from "../auth/members";
import type { TenantContext } from "../tenant";
import { safeErrorFields, toolError } from "./errors";

const Input = z.strictObject({});
const Output = z.object({
  companies: z.array(MyCompany).describe("Every company you belong to, the one this connection works in first."),
  how_to_switch: z.string().describe("How to work in another company."),
});

// There is deliberately no switch_company tool: a token speaks for the one
// company picked when the app connected, for its whole life (TENANCY.md).
const HOW_TO_SWITCH =
  "This connection works in one company only. To work in another, disconnect this app in Claude or ChatGPT, connect it again and pick that company on the company screen. No tool can change the company of a connection.";

export function registerListMyCompanies(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the user belongs to, with their role in each, and which one this connection works in. Use it when the user asks which companies they can use, which company they are in now, or how to switch. It can't switch companies: tell the user to reconnect the app and pick the other company.",
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let companies: MyCompany[];
      try {
        companies = await listMyCompanies(ctx);
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_auth_db_error", action: "list my companies", requestId: ctx.requestId, ...safeErrorFields(error) }));
        return toolError("Couldn't list your companies because the database didn't respond. Try again in a few seconds.");
      }
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`);
      return {
        content: [{ type: "text", text: `${lines.join("\n")}\n\n${HOW_TO_SWITCH}` }],
        structuredContent: { companies, how_to_switch: HOW_TO_SWITCH },
      };
    },
  );
}
