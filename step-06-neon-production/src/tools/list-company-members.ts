import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import { CompanyMember, listCompanyMembers } from "../auth/members";
import { safeErrorFields, toolError } from "./errors";

const ListMembersInput = z.object({
  limit: z.number().int().min(1).max(100).default(50).describe("How many members to return, from 1 to 100. Defaults to 50."),
  cursor: z
    .string()
    .regex(/^\d{1,6}$/, { error: "cursor must be the nextCursor from a previous list_company_members result." })
    .optional()
    .describe("The nextCursor from a previous list_company_members result, to get the next page. Leave it out for the first page."),
});

const ListMembersOutput = z.object({
  members: z.array(CompanyMember).describe("The members on this page, in the order they joined."),
  nextCursor: z.string().optional().describe("Pass this as cursor to get more members. Missing when there are no more."),
});

export function registerListCompanyMembers(server: McpServer, caller: Caller): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company, with each person's name, email and role (admin or member). Only company admins may use this. Use it when an admin asks who is in their company or who has which role.",
      inputSchema: ListMembersInput,
      outputSchema: ListMembersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }) => {
      // The role check comes first, before any data is read. caller.role was
      // looked up in the database on this request, so a demotion counts at once.
      if (caller.role !== "admin") {
        return toolError(
          "Forbidden (403): list_company_members is only for company admins, and your role in this company is member. Tell the user they need an admin of their company to see the member list. Don't retry.",
        );
      }

      let page: Awaited<ReturnType<typeof listCompanyMembers>>;
      try {
        page = await listCompanyMembers(caller.orgId, limit, cursor ? Number(cursor) : 0);
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_auth_db_error", action: "list company members", ...safeErrorFields(error) }));
        return toolError("Couldn't list the company's members because the database didn't respond. Try again in a few seconds.");
      }

      const offset = cursor ? Number(cursor) : 0;
      const nextCursor = page.hasMore ? String(offset + page.members.length) : undefined;
      const lines = page.members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
      return {
        content: [
          {
            type: "text",
            text: `${page.members.length} member(s)${nextCursor ? " on this page, more available" : ""}:\n${lines.join("\n")}`,
          },
        ],
        structuredContent: nextCursor ? { members: page.members, nextCursor } : { members: page.members },
      };
    },
  );
}
