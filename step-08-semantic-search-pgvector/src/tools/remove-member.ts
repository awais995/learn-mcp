import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MemberActionError, type RemovedMember, removeMember } from "../auth/members";
import type { TenantContext } from "../tenant";
import { forbidden, safeErrorFields, toolError } from "./errors";

const Input = z.strictObject({
  email: z.email().max(200).describe("The email address of the member to remove from the user's company."),
});

const Output = z.object({
  removed: z.object({ name: z.string(), email: z.string(), role: z.enum(["admin", "member"]) }),
});

export function registerRemoveMember(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from the user's company by email. They lose access on their very next request, and their connected apps can't get new access for this company. Only company admins may use this, and an admin can't remove themselves. Always confirm with the user, naming the person, before calling it: it can't be undone except by inviting them again.",
      inputSchema: Input,
      outputSchema: Output,
      // Deletes a membership: destructive. Removing someone already removed
      // changes nothing more, so it's idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      if (ctx.role !== "admin") return forbidden("remove_member", "remove people");
      let removed: RemovedMember;
      try {
        removed = await removeMember(ctx, email);
      } catch (error) {
        if (error instanceof MemberActionError) return toolError(`${error.message} Nothing was changed.`);
        console.error(JSON.stringify({ event: "tool_auth_db_error", action: "remove member", requestId: ctx.requestId, ...safeErrorFields(error) }));
        return toolError("Couldn't remove the member because the database didn't respond. Nothing may have changed; check with list_company_members before trying again.");
      }
      return {
        content: [{ type: "text", text: `Removed ${removed.name} <${removed.email}> (${removed.role}) from the company. Their next request is refused.` }],
        structuredContent: { removed },
      };
    },
  );
}
