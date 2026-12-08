import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcpRequest, signedInOwner } from "./helpers";

type Note = { id: string; account: string; title: string; body: string; kind: string; createdAt: string };
type NoteList = { notes: Omit<Note, "body">[]; nextCursor?: string };

describe("notes tools", () => {
  it("lists the notes tools and the members tool", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[] };
    };
    const tools = body.result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);

    // The hints hosts use to decide what needs a confirmation.
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(hints.list_notes?.readOnlyHint).toBe(true);
    expect(hints.get_note?.readOnlyHint).toBe(true);
    expect(hints.create_note?.readOnlyHint).toBe(false);
    expect(hints.delete_note?.destructiveHint).toBe(true);
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool<Note>("create_note", {
      account: "Karachi Foods",
      title: "Wants a price list",
      body: "Called Ali. He wants the new price list on Friday.",
      kind: "call",
    });
    expect(created.result.isError).toBeFalsy();
    const note = created.result.structuredContent;
    expect(note.kind).toBe("call");

    const read = await callTool<Note>("get_note", { id: note.id });
    expect(read.result.structuredContent).toEqual(note);

    const listed = await callTool<NoteList>("list_notes", { limit: 50 });
    expect(listed.result.structuredContent.notes.map((n) => n.id)).toContain(note.id);

    const deleted = await callTool<{ id: string; deleted: boolean }>("delete_note", { id: note.id });
    expect(deleted.result.structuredContent).toEqual({ id: note.id, deleted: true });

    const gone = await callTool<Note>("get_note", { id: note.id });
    expect(gone.result.isError).toBe(true);
    expect(gone.result.content[0]?.text).toContain("list_notes");
  });

  it("defaults kind to general", async () => {
    const created = await callTool<Note>("create_note", { account: "Lahore Mart", title: "Intro", body: "First meeting." });
    expect(created.result.structuredContent.kind).toBe("general");
  });

  it("returns a recoverable error when deleting a note that doesn't exist", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("nothing was deleted");
  });

  it("rejects invalid input before the tool runs", async () => {
    const badKind = await callTool("create_note", { account: "A", title: "T", body: "B", kind: "phone" });
    expect(badKind.result.isError).toBe(true);

    const badId = await callTool("get_note", { id: "not-a-uuid" });
    expect(badId.result.isError).toBe(true);
  });

  it("answers 404 outside /mcp", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/"));
    expect(res.status).toBe(404);
  });
});

describe("error handling", () => {
  it("explains what a valid note ID looks like", async () => {
    const reply = await callTool("get_note", { id: "note-1" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("from list_notes or create_note");
  });

  it("returns a recoverable error, not a throw, for a note it can't read", async () => {
    const id = crypto.randomUUID();
    const { orgId, userId } = signedInOwner();
    await env.NOTES.put(`org:${orgId}:user:${userId}:note:${id}`, JSON.stringify({ id, title: "missing fields" }));

    const reply = await callTool("get_note", { id });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("delete_note");

    // The unreadable note can still be removed.
    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.isError).toBeFalsy();
  });
});
