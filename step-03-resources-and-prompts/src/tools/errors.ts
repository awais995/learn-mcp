import { NoteStoreError } from "../notes/store";

// Every failure a tool reports goes through these two helpers, so the model
// always gets the same shape: isError plus one sentence on what to do next.
// A tool never throws: a thrown error reaches the model as an opaque failure.

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// For an unexpected failure while talking to KV. The full error goes to the
// Worker's logs (observability is on in wrangler.jsonc), never to the model:
// it may hold internal details, and the model can't act on them anyway.
export function storageFailure(action: string, error: unknown, retryHint = "Try again in a few seconds.") {
  if (error instanceof NoteStoreError) return toolError(error.message);
  console.error(`Failed to ${action}:`, error);
  return toolError(
    `Couldn't ${action} because the notes store didn't respond. This is usually temporary. ${retryHint} If it keeps failing, tell the user.`,
  );
}
