import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpRequest } from "./helpers";

type PromptMessage = { role: string; content: { type: string; text: string } };
type RpcReply<T> = { result?: T; error?: { code: number; message: string } };

async function rpc<T>(method: string, params: Record<string, unknown>, name?: string): Promise<RpcReply<T>> {
  const res = await exports.default.fetch(mcpRequest(1, method, params, name));
  return (await res.json()) as RpcReply<T>;
}

// prompts/get mirrors the prompt's name in the Mcp-Name header.
const getPrompt = (args?: Record<string, string>) =>
  rpc<{ messages: PromptMessage[] }>("prompts/get", { name: "summarize_notes", ...(args && { arguments: args }) }, "summarize_notes");

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const reply = await rpc<{ prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[] }>("prompts/list", {});
    const prompt = reply.result?.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(prompt?.arguments?.[0]?.required).not.toBe(true);
  });

  it("without a tag, tells the model to read every note with the tools and resources", async () => {
    const reply = await getPrompt();
    expect(reply.error).toBeUndefined();
    const [message] = reply.result!.messages;
    expect(message?.role).toBe("user");
    const text = message!.content.text;
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://<id>");
    expect(text).toContain("Include every note.");
  });

  it("with a tag, limits the summary to matching notes", async () => {
    const reply = await getPrompt({ tag: "Karachi Foods" });
    expect(reply.result?.messages[0]?.content.text).toContain('matches "Karachi Foods"');
  });

  it("refuses a tag that is too long", async () => {
    const reply = await getPrompt({ tag: "x".repeat(101) });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
  });
});
