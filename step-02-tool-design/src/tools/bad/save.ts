import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// ⚠️ A DELIBERATELY BAD TOOL, kept only for the comparison in
// tool-design-comparison.md. It is not registered in src/server.ts, so it never
// ships. It does the same job as create_note (src/tools/create-note.ts).
//
// Everything wrong with it is on purpose:
// - a vague name ("save" what?) that matches almost any request
// - no title, no description, no annotations
// - a loose schema: one free-text field, no limits, no kinds
// - a bare "ok" reply with no ID and no structured content
// - an error that is thrown instead of returned

export function registerBadSave(server: McpServer): void {
  server.registerTool(
    "save",
    {
      inputSchema: z.object({
        data: z.string(),
        type: z.string().optional(),
      }),
    },
    async ({ data, type }) => {
      if (!data) throw new Error("bad input");
      await env.NOTES.put(`note:${crypto.randomUUID()}`, JSON.stringify({ data, type }));
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
