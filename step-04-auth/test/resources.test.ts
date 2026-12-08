import type { ServerNotifier } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { callTool, mcpRequest } from "./helpers";

type Note = { id: string; account: string; title: string; body: string; kind: string; createdAt: string };
type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string; data?: { uri?: string } } };

async function rpc<T>(method: string, params: Record<string, unknown>, name?: string): Promise<RpcReply<T>> {
  const res = await exports.default.fetch(mcpRequest(1, method, params, name));
  return (await res.json()) as RpcReply<T>;
}

async function readResource(uri: string) {
  // resources/read mirrors the URI in the Mcp-Name header.
  return rpc<{ contents: { uri: string; mimeType: string; text: string }[] }>("resources/read", { uri }, uri);
}

async function createNote(title: string): Promise<Note> {
  const created = await callTool<Note>("create_note", { account: "Lahore Traders", title, body: `Body of ${title}.`, kind: "meeting" });
  return created.result.structuredContent;
}

describe("notes as resources", () => {
  it("publishes the note://{id} template", async () => {
    const reply = await rpc<{ resourceTemplates: { uriTemplate: string; mimeType?: string }[] }>("resources/templates/list", {});
    expect(reply.result?.resourceTemplates).toContainEqual(expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }));
  });

  it("lists a created note and reads it back as markdown", async () => {
    const note = await createNote("Quarterly review");

    const listed = await rpc<{ resources: { uri: string; name: string; mimeType: string }[] }>("resources/list", {});
    expect(listed.result?.resources).toContainEqual(
      expect.objectContaining({ uri: `note://${note.id}`, name: "Quarterly review", mimeType: "text/markdown" }),
    );

    const read = await readResource(`note://${note.id}`);
    const content = read.result?.contents[0];
    expect(content?.uri).toBe(`note://${note.id}`);
    expect(content?.text).toContain("# Quarterly review");
    expect(content?.text).toContain("Body of Quarterly review.");
  });

  it("drops a deleted note from the list", async () => {
    const note = await createNote("Gone soon");
    await callTool("delete_note", { id: note.id });

    const listed = await rpc<{ resources: { uri: string }[] }>("resources/list", {});
    expect(listed.result?.resources.map((r) => r.uri)).not.toContain(`note://${note.id}`);
  });

  it("answers an unknown or malformed note URI with -32602, not empty contents", async () => {
    const missing = await readResource("note://00000000-0000-4000-8000-000000000000");
    expect(missing.result).toBeUndefined();
    expect(missing.error?.code).toBe(-32602);
    expect(missing.error?.data?.uri).toBe("note://00000000-0000-4000-8000-000000000000");

    const malformed = await readResource("note://not-a-uuid");
    expect(malformed.error?.code).toBe(-32602);
  });

  it("tells listeners the resource list changed after a create or a real delete, and not after a no-op delete", async () => {
    // A handler of our own with a fake notifier that counts calls. Reading a
    // live subscriptions/listen stream from a test isn't possible: workerd
    // won't let one request's stream be read from another request's context.
    // The curl commands in NOTES.md show the real stream end to end.
    const calls: string[] = [];
    const fake: ServerNotifier = {
      toolsChanged: () => calls.push("tools"),
      promptsChanged: () => calls.push("prompts"),
      resourcesChanged: () => calls.push("resources"),
      resourceUpdated: (uri) => calls.push(`updated ${uri}`),
    };
    // Straight to the MCP handler, skipping the token check, so we pass a
    // caller ourselves.
    const caller = { userId: "user-1", orgId: "org-1", role: "member" as const };
    const handler = createMcpHandler(() => createServer(fake, caller), { route: "/mcp" });
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await handler(mcpRequest(id, "tools/call", { name, arguments: args }, name), env, createExecutionContext());
      return (await res.json()) as { result: { isError?: boolean; structuredContent: Note } };
    };

    const created = await call(1, "create_note", { account: "Lahore Traders", title: "Counted", body: "Counted." });
    expect(calls).toEqual(["resources"]);

    await call(2, "delete_note", { id: created.result.structuredContent.id });
    expect(calls).toEqual(["resources", "resources"]);

    const again = await call(3, "delete_note", { id: created.result.structuredContent.id });
    expect(again.result.isError).toBe(true);
    expect(calls).toEqual(["resources", "resources"]);
  });
});
