import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { INVITATION_DAYS, type Invitation, inviteMember, MemberActionError } from "../auth/members";
import type { TenantContext } from "../tenant";
import { forbidden, safeErrorFields, toolError } from "./errors";

const Input = z.strictObject({
  email: z.email().max(200).describe("The email address of the person to invite. Only someone signed in with exactly this email can accept."),
  role: z.enum(["member", "admin"]).default("member").describe("Their role once they accept: member (the default) or admin."),
});

const Output = z.object({
  email: z.string(),
  role: z.enum(["member", "admin"]),
  accept_link: z.string().describe("The link the invitee opens, signed in with the invited email, to accept."),
  expires_at: z.string().describe("When the invitation runs out (ISO 8601, UTC)."),
  renewed: z.boolean().describe("True when a pending invitation for this email was renewed instead of a new one made."),
});

export function registerInviteMember(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description: `Invite someone into the user's company by email, as a member or an admin. Only company admins may use this. Stockroom sends no email: the result has an accept link that the admin must pass on to the invitee themselves. The invitee opens it, signs in (or creates an account) with exactly the invited email, and accepts; an account whose email isn't verified can't accept yet. The invitation lasts ${INVITATION_DAYS} days. Inviting the same email again renews it.`,
      inputSchema: Input,
      outputSchema: Output,
      // Creates an invitation; doesn't change existing data. Repeating it
      // renews the same invitation rather than making another.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (ctx.role !== "admin") return forbidden("invite_member", "invite people");
      let invitation: Invitation;
      try {
        invitation = await inviteMember(ctx, email, role);
      } catch (error) {
        if (error instanceof MemberActionError) return toolError(`${error.message} Nothing was changed.`);
        console.error(JSON.stringify({ event: "tool_auth_db_error", action: "invite member", requestId: ctx.requestId, ...safeErrorFields(error) }));
        return toolError("Couldn't create the invitation because the database didn't respond. Try again in a few seconds.");
      }
      const link = new URL(`/accept-invitation?id=${encodeURIComponent(invitation.id)}`, env.BETTER_AUTH_URL).toString();
      return {
        content: [
          {
            type: "text",
            text: `${invitation.renewed ? "Renewed the invitation" : "Invited"} ${invitation.email} as ${invitation.role}. Stockroom sends no email, so give them this link yourself: ${link}\nThey must sign in with ${invitation.email} to accept. It expires ${invitation.expiresAt}.`,
          },
        ],
        structuredContent: {
          email: invitation.email,
          role: invitation.role,
          accept_link: link,
          expires_at: invitation.expiresAt,
          renewed: invitation.renewed,
        },
      };
    },
  );
}
