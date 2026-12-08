import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNote, listNotes, type Note, type NoteOwner, type NoteSummary } from "../notes/store";
import type { Caller } from "../auth/caller";

// Each note is also a resource: data with a URI that the host app (or the
// person, through an attach menu) chooses to read into context. Tools are
// picked by the model; resources are picked by the application. The same KV
// store backs both, so a note saved with create_note is readable here too.

// SDK 2.4.0 calls a template's list callback without the client's cursor, so
// resources/list can't page through KV for us. We return at most this many
// notes and leave longer lists to the list_notes tool, which does page.
const MAX_LISTED = 100;

const NoteId = z.uuid();

export function noteUri(id: string): string {
  return `note://${id}`;
}

// The resource entry a client sees in resources/list.
function toResource(note: NoteSummary) {
  return {
    uri: noteUri(note.id),
    name: note.title,
    title: `${note.title} (${note.account})`,
    description: `A ${note.kind.replace("_", "-")} note about ${note.account}, saved ${note.createdAt}.`,
    mimeType: "text/markdown",
    annotations: { lastModified: note.createdAt },
  };
}

// What resources/read returns: the whole note as markdown, so a host can
// drop it straight into the conversation.
function toMarkdown(note: Note): string {
  return [
    `# ${note.title}`,
    "",
    `- Account: ${note.account}`,
    `- Kind: ${note.kind}`,
    `- Saved: ${note.createdAt}`,
    `- ID: ${note.id}`,
    "",
    note.body,
  ].join("\n");
}

async function listForResources(owner: NoteOwner): Promise<NoteSummary[]> {
  const collected: NoteSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await listNotes(owner, Math.min(50, MAX_LISTED - collected.length), cursor);
    collected.push(...page.notes);
    cursor = page.nextCursor;
  } while (cursor && collected.length < MAX_LISTED);
  return collected.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function registerNoteResources(server: McpServer, caller: Caller): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => ({ resources: (await listForResources(caller)).map(toResource) }),
    }),
    {
      title: "Customer note",
      description:
        "One saved note about a customer account, as markdown: title, account, kind, date and the full text. Attach it to give the conversation that note's details.",
      mimeType: "text/markdown",
    },
    async (uri, { id }) => {
      // The template matches any note://<something>, so check the ID ourselves.
      // An unknown or malformed ID is "not found": -32602 with the URI, as the
      // spec asks, never an empty contents array.
      const parsed = NoteId.safeParse(id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href, `Not a note URI: ${uri.href}. Note URIs look like note://<id>, with an ID from list_notes.`);

      const note = await getNote(caller, parsed.data);
      if (!note) throw new ResourceNotFoundError(uri.href, `No note has the URI ${uri.href}. It may have been deleted.`);

      return { contents: [{ uri: noteUri(note.id), mimeType: "text/markdown", text: toMarkdown(note) }] };
    },
  );
}
