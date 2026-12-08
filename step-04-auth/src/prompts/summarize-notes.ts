import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_KINDS } from "../notes/store";
import type { Caller } from "../auth/caller";

// A prompt is picked by the person (usually as a slash command), not by the
// model. Its handler only builds messages: it reads nothing and changes
// nothing. The model then fetches the notes itself with the tools and
// resources, so a large store never gets pasted into the conversation at once.

// Prompt arguments always arrive as strings, so the schema is a string too.
const SummarizeNotesArgs = z.object({
  tag: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe(
      `Optional. Only summarize notes whose account or kind matches this, for example "Karachi Foods" or "follow_up". Kinds: ${NOTE_KINDS.join(", ")}.`,
    ),
});

function instructions(tag: string | undefined): string {
  const scope = tag
    ? `Only include notes whose account or kind matches "${tag}" (ignore case; a kind may be written with a space or a hyphen instead of "_"). If none match, say so and list the accounts and kinds that do exist.`
    : "Include every note.";

  return [
    "Summarize my saved customer notes from the Stockroom notes server.",
    "",
    "How to get the notes:",
    "1. Call the list_notes tool with limit 50. If the result has a nextCursor, call it again with that cursor until there is none.",
    `2. ${scope}`,
    "3. Read the full text of each note you include, either by calling get_note with its id or by reading the resource note://<id>. Skip notes whose full text is already in this conversation.",
    "",
    "How to write the summary:",
    "- Group the notes by account, accounts with the most recent note first.",
    '- Put open follow-ups first: notes of kind "follow_up", and any note that promises something by a date.',
    "- For each account, give two to four bullets on what happened and what is still to do, and name the notes you used by title.",
    "- Use only what the notes say. Don't guess names, dates or amounts that aren't in them.",
    "- If there are no notes, say so and offer to save one with create_note.",
    "",
    "Don't create or delete any notes while summarizing.",
  ].join("\n");
}

export function registerSummarizeNotes(server: McpServer, caller: Caller): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize customer notes",
      description:
        "Summarize your saved customer notes by account, with open follow-ups first. Optionally limit it to one account or one kind of note with tag.",
      argsSchema: SummarizeNotesArgs,
    },
    ({ tag }) => ({
      description: tag ? `Summarize the customer notes matching "${tag}"` : "Summarize all customer notes",
      messages: [{ role: "user" as const, content: { type: "text" as const, text: instructions(tag) } }],
    }),
  );
}
