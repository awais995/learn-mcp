import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listNotes, NoteSummary } from "../notes/store";
import { storageFailure } from "./errors";
import type { Caller } from "../auth/caller";

const ListNotesInput = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("How many notes to return, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("The nextCursor from a previous list_notes result, to get the next page. Leave it out for the first page."),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("The notes on this page, newest first, without their full text."),
  nextCursor: z.string().optional().describe("Pass this as cursor to get more notes. Missing when there are no more."),
});

export function registerListNotes(server: McpServer, caller: Caller): void {
  server.registerTool(
    "list_notes",
    {
      title: "List customer notes",
      description:
        "List the saved notes about customer accounts, newest first, with each note's ID, account, title and kind but not its full text. Use this when the user asks what notes they have, or to find a note's ID. To read one note in full, use get_note.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }) => {
      let page: Awaited<ReturnType<typeof listNotes>>;
      try {
        page = await listNotes(caller, limit, cursor);
      } catch (error) {
        return storageFailure("list the notes", error);
      }

      const lines = page.notes.map((n) => `- ${n.title} (${n.account}, ${n.kind}, id ${n.id})`);
      let text = page.notes.length === 0 ? "There are no notes yet. Use create_note to add one." : lines.join("\n");
      if (page.nextCursor) text += "\nMore notes are available: call list_notes again with the nextCursor.";

      return { content: [{ type: "text", text }], structuredContent: page };
    },
  );
}
