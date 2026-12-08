import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { ServerNotifier } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { Caller } from "../src/auth/caller";
import { createServer } from "../src/server";
import { callTool, mcpRequest } from "./helpers";
import { connect } from "./oauth";

type Note = { id: string; title: string };
type NoteList = { notes: Note[] };
type Members = { members: { email: string; role: string }[] };

const newEmail = (name: string) => `${name}-${crypto.randomUUID()}@example.com`;

describe("each user sees only their own notes", () => {
  it("keeps users in different companies apart, through the real sign-in", async () => {
    const ayesha = await connect("Ayesha", newEmail("ayesha"));
    const bilal = await connect("Bilal", newEmail("bilal"));

    const created = await callTool<Note>("create_note", { account: "Karachi Foods", title: "Ayesha's secret", body: "Private." }, 1, ayesha.accessToken);
    const id = created.result.structuredContent.id;

    // Bilal knows the ID, but can't read, list or delete Ayesha's note.
    const read = await callTool("get_note", { id }, 2, bilal.accessToken);
    expect(read.result.isError).toBe(true);
    expect(read.result.content[0]?.text).toContain("No note has the ID");

    const listed = await callTool<NoteList>("list_notes", { limit: 50 }, 3, bilal.accessToken);
    expect(listed.result.structuredContent.notes.map((n) => n.id)).not.toContain(id);

    const deleted = await callTool("delete_note", { id }, 4, bilal.accessToken);
    expect(deleted.result.isError).toBe(true);

    // Ayesha's note is untouched.
    const mine = await callTool<Note>("get_note", { id }, 5, ayesha.accessToken);
    expect(mine.result.structuredContent.title).toBe("Ayesha's secret");
  });

  it("keeps two users in the same company apart", async () => {
    // Two callers in one company, straight into the MCP server (the token
    // check is tested elsewhere), to show the user part of the key matters.
    const call = async (caller: Caller, id: number, name: string, args: Record<string, unknown>) => {
      const noop: ServerNotifier = { toolsChanged() {}, promptsChanged() {}, resourcesChanged() {}, resourceUpdated() {} };
      const handler = createMcpHandler(() => createServer(noop, caller), { route: "/mcp" });
      const res = await handler(mcpRequest(id, "tools/call", { name, arguments: args }, name, ""), env, createExecutionContext());
      return (await res.json()) as { result: { isError?: boolean; structuredContent: Note & NoteList } };
    };
    const orgId = crypto.randomUUID();
    const sara: Caller = { orgId, userId: "sara", role: "admin" };
    const omar: Caller = { orgId, userId: "omar", role: "member" };

    const created = await call(sara, 1, "create_note", { account: "Lahore Mart", title: "Sara's note", body: "Hers." });
    const id = created.result.structuredContent.id;

    expect((await call(omar, 2, "get_note", { id })).result.isError).toBe(true);
    expect((await call(omar, 3, "list_notes", {})).result.structuredContent.notes).toEqual([]);
    // Even an admin of the same company can't read a member's notes: notes
    // are private to their owner.
    expect((await call(sara, 4, "get_note", { id })).result.isError).toBeFalsy();
    const omarAsAdmin: Caller = { ...omar, role: "admin" };
    expect((await call(omarAsAdmin, 5, "get_note", { id })).result.isError).toBe(true);
  });

  it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const zara = await connect("Zara", newEmail("zara"));
    const created = await callTool<Note>("create_note", { account: "A", title: "T", body: "B" }, 1, zara.accessToken);
    const key = `org:${zara.claims.org_id}:user:${zara.claims.sub}:note:${created.result.structuredContent.id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company for an admin", async () => {
    const email = newEmail("admin");
    const admin = await connect("Admin", email);
    const reply = await callTool<Members>("list_company_members", {}, 1, admin.accessToken);
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.members).toEqual([expect.objectContaining({ email, role: "admin" })]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const hamza = await connect("Hamza", newEmail("hamza"));
    // Hamza is made a member of his company; the next call sees it, because
    // the role is looked up on every request, not read from the token.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?")
      .bind(hamza.claims.sub, hamza.claims.org_id)
      .run();

    const reply = await callTool<Members>("list_company_members", {}, 1, hamza.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("Forbidden (403)");
    expect(reply.result.structuredContent).toBeUndefined();
  });
});
