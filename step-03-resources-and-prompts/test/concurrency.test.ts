import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

type Note = { id: string; account: string; title: string; body: string };

describe("stateless server", () => {
  it("keeps 20 concurrent create_note calls separate", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i}`);

    // Fire all 20 at once. Any state shared between requests would show up as
    // a reply, or a stored note, carrying another caller's account.
    const created = await Promise.all(
      accounts.map((account, i) =>
        callTool<Note>("create_note", { account, title: `Note ${i}`, body: `Body ${i}` }, i),
      ),
    );

    created.forEach((reply, i) => {
      expect(reply.id).toBe(i);
      expect(reply.result.structuredContent.account).toBe(accounts[i]);
    });

    // Read each note back from KV: every one was stored under its own ID.
    const read = await Promise.all(
      created.map((reply) => callTool<Note>("get_note", { id: reply.result.structuredContent.id })),
    );
    read.forEach((reply, i) => {
      expect(reply.result.structuredContent.account).toBe(accounts[i]);
      expect(reply.result.structuredContent.body).toBe(`Body ${i}`);
    });
  });
});
