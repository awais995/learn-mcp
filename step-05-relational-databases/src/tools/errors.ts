import { DatabaseUnavailableError } from "../db/client";

// Every failure a tool reports goes through these two helpers, so the model
// always gets the same shape: isError plus one sentence on what to do next.
// A tool never throws: a thrown error reaches the model as an opaque failure.

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// For a failure while talking to Neon. The full error goes to the Worker's
// logs (observability is on in wrangler.jsonc), never to the model: it may
// hold internal details such as table names or the host, and the model
// can't act on them anyway.
export function databaseFailure(action: string, error: unknown) {
  console.error(JSON.stringify({ event: "tool_db_error", action, message: error instanceof Error ? error.message : String(error) }));
  if (error instanceof DatabaseUnavailableError) {
    return toolError(`Couldn't ${action} because the sales database is unavailable right now. Try again in a few seconds; if it keeps failing, tell the user.`);
  }
  return toolError(`Couldn't ${action} because of an error in the sales database. Don't retry; tell the user it failed.`);
}
