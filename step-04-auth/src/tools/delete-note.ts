import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote } from "../notes/store";
import { storageFailure, toolError } from "./errors";
import type { Caller } from "../auth/caller";

const DeleteNoteInput = z.object({
  id: z
    .uuid({ error: "id must be a note ID (a UUID) from list_notes or create_note." })
    .describe("The ID of the note to delete, as returned by list_notes or create_note."),
});

const DeleteNoteOutput = z.object({
  id: z.uuid().describe("The ID of the deleted note."),
  deleted: z.literal(true).describe("Always true: the note is gone."),
});

export function registerDeleteNote(server: McpServer, caller: Caller, notify: ServerNotifier): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a customer note",
      description:
        "Permanently delete one saved customer note by its ID. Use this only when the user asks to delete or remove a specific note. It cannot be undone. If you don't have the ID, call list_notes first.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      // destructiveHint tells the host to ask the user before running it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let deleted: boolean;
      try {
        deleted = await deleteNote(caller, id);
      } catch (error) {
        return storageFailure("delete the note", error);
      }

      if (!deleted) {
        return toolError(`No note has the ID ${id}, so nothing was deleted. Call list_notes to see the notes and their IDs.`);
      }

      // Its note://{id} resource is gone too. Only sent when something was
      // actually deleted: a no-op delete changes nothing.
      notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true as const },
      };
    },
  );
}
