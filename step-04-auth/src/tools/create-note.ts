import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote, Note, NOTE_KINDS } from "../notes/store";
import { storageFailure } from "./errors";
import type { Caller } from "../auth/caller";

const CreateNoteInput = z.object({
  account: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The customer account the note is about, for example "Karachi Foods".'),
  title: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe('A short title, for example "Wants a price list on Friday".'),
  body: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("The full text of the note, in the user's words. Up to 4,000 characters."),
  kind: z
    .enum(NOTE_KINDS)
    .default("general")
    .describe('What kind of note it is: "call", "meeting", "email", "follow_up" or "general". Defaults to "general".'),
});

export function registerCreateNote(server: McpServer, caller: Caller, notify: ServerNotifier): void {
  server.registerTool(
    "create_note",
    {
      title: "Save a customer note",
      description:
        "Save a new note about a customer account, such as a call, a meeting or a follow-up to do. Use this when the user asks to note, log, record or remember something about a customer. Returns the new note with its ID. Each call saves a new note, so don't call it twice for the same note.",
      inputSchema: CreateNoteInput,
      outputSchema: Note,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      let note: Note;
      try {
        note = await createNote(caller, input);
      } catch (error) {
        // The save may have gone through before the error, so a blind retry
        // could create a duplicate.
        return storageFailure("save the note", error, "Call list_notes to check whether it was saved before trying again.");
      }
      // A new note is a new note://{id} resource, so the resource list changed.
      notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" for ${note.account} (id ${note.id}).` }],
        structuredContent: note,
      };
    },
  );
}
