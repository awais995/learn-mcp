import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNote, Note } from "../notes/store";
import { storageFailure, toolError } from "./errors";
import type { Caller } from "../auth/caller";

const GetNoteInput = z.object({
  id: z
    .uuid({ error: "id must be a note ID (a UUID) from list_notes or create_note." })
    .describe("The note's ID, as returned by list_notes or create_note."),
});

export function registerGetNote(server: McpServer, caller: Caller): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a customer note",
      description:
        "Read one saved customer note in full, including its text, by its ID. Use this when the user wants the details of a specific note. If you don't have the ID, call list_notes first.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await getNote(caller, id);
      } catch (error) {
        return storageFailure("read the note", error);
      }

      // A recoverable error: it tells the model what to do next.
      if (!note) {
        return toolError(`No note has the ID ${id}. Call list_notes to see the notes and their IDs.`);
      }

      return {
        content: [{ type: "text", text: `${note.title} (${note.account}, ${note.kind}, ${note.createdAt})\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );
}
