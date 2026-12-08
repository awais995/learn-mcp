import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, never in the Worker's memory. Cloudflare runs many
// copies of this Worker and can start or stop any of them at any time, so a
// note kept in a variable would vanish, or be visible to only one copy.
// KV is shared by every copy. It is eventually consistent: a change can take
// up to about a minute to show up in other locations, which is fine for notes.

// Every key starts with the company and the user who owns the note:
//   org:<orgId>:user:<userId>:note:<noteId>
// So one user's notes are a single key prefix, and listing that prefix can
// never return another user's notes, or another company's. The IDs come only
// from the verified caller (src/auth/caller.ts), never from tool input.
export type NoteOwner = { orgId: string; userId: string };

function ownerPrefix(owner: NoteOwner): string {
  // Better Auth IDs never contain ":", but check: a ":" in an ID could make
  // one owner's prefix overlap another's.
  if (owner.orgId.includes(":") || owner.userId.includes(":")) throw new Error("Invalid owner ID");
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

// The kinds of note a sales rep writes. An enum lets the model pick one of a
// fixed set instead of inventing labels like "phone call" or "Call".
export const NOTE_KINDS = ["call", "meeting", "email", "follow_up", "general"] as const;

// One schema for a stored note: the TypeScript type, the runtime check on
// what comes back from KV, and the tools' output schemas all come from here.
export const Note = z.object({
  id: z.uuid().describe("The note's ID. Pass it to get_note or delete_note."),
  account: z.string().describe("The customer account the note is about."),
  title: z.string().describe("A short title for the note."),
  body: z.string().describe("The full text of the note."),
  kind: z.enum(NOTE_KINDS).describe("What kind of note it is."),
  createdAt: z.string().describe("When the note was created, in ISO 8601 format (UTC)."),
});
export type Note = z.infer<typeof Note>;

// The short form that list_notes returns. It is stored as KV metadata, so a
// list needs one KV call, not one call per note. KV metadata is capped at
// 1,024 bytes, which the input limits on account and title keep us under.
export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;

// An error whose message is written for the model: it says what went wrong and
// what to do next. Tools pass its message on as is (see src/tools/errors.ts).
export class NoteStoreError extends Error {}

function keyFor(owner: NoteOwner, id: string): string {
  return `${ownerPrefix(owner)}${id}`;
}

export async function createNote(owner: NoteOwner, input: Omit<Note, "id" | "createdAt">): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
  const summary: NoteSummary = {
    id: note.id,
    account: note.account,
    title: note.title,
    kind: note.kind,
    createdAt: note.createdAt,
  };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

// Returns null when the owner has no such note, including when the ID is
// another user's note: their key has a different prefix, so it isn't found. Data read back from storage is
// checked against the schema too, so a corrupted value fails loudly here
// instead of reaching the model as nonsense.
export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const value = await env.NOTES.get(keyFor(owner, id), "json");
  if (value === null) return null;
  const parsed = Note.safeParse(value);
  if (!parsed.success) {
    throw new NoteStoreError(
      `Note ${id} is saved in a format this server can't read, so it can't be shown. Tell the user. It can still be removed with delete_note.`,
    );
  }
  return parsed.data;
}

// Returns false when there was nothing to delete, so the tool can say so.
export async function deleteNote(owner: NoteOwner, id: string): Promise<boolean> {
  const existing = await env.NOTES.get(keyFor(owner, id));
  if (existing === null) return false;
  await env.NOTES.delete(keyFor(owner, id));
  return true;
}

export async function listNotes(
  owner: NoteOwner,
  limit: number,
  cursor: string | undefined,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  let page: KVNamespaceListResult<unknown>;
  try {
    page = await env.NOTES.list({ prefix: ownerPrefix(owner), limit, cursor });
  } catch (error) {
    // KV rejects a cursor that is malformed or too old. Anything else is a
    // storage failure, which the tool reports in general terms.
    if (cursor) {
      throw new NoteStoreError(
        "That cursor is invalid or has expired. Call list_notes again without a cursor to start from the first page.",
      );
    }
    throw error;
  }
  const notes = page.keys
    .map((key) => NoteSummary.safeParse(key.metadata))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data)
    // KV lists keys in key order, which for random IDs means no useful order,
    // so sort each page newest first.
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}
