import { DatabaseUnavailableError } from "../db/client";

// Every failure a tool reports goes through these two helpers, so the model
// always gets the same shape: isError plus one sentence on what to do next.
// A tool never throws: a thrown error reaches the model as an opaque failure.

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// For a member calling an admin-only tool. The check runs first, before any
// data is read or written; the role was read from the database on this
// request, so a demotion counts at once.
export function forbidden(tool: string, what: string) {
  return toolError(
    `Forbidden (403): ${tool} is only for company admins, and your role in this company is member. Tell the user they need an admin of their company to ${what}. Don't retry.`,
  );
}

// For a failure while talking to Neon. Nothing from the error reaches the
// model: it may hold internal details such as table names or the host, and
// the model can't act on them anyway.
//
// The log gets only what identifies the KIND of failure (book lesson 19.10):
// the SQLSTATE code and the table and constraint names. Never the message
// or detail. Postgres puts row values there ("Key (org_id, email)=(org_1,
// ana@example.com) already exists", "invalid input syntax: ..."), and logs
// are read by people and tools that may not see that company's data.
export function databaseFailure(action: string, error: unknown) {
  console.error(JSON.stringify({ event: "tool_db_error", action, ...safeErrorFields(error) }));
  if (error instanceof DatabaseUnavailableError) {
    return toolError(`Couldn't ${action} because the sales database is unavailable right now. Try again in a few seconds; if it keeps failing, tell the user.`);
  }
  return toolError(`Couldn't ${action} because of an error in the sales database. Don't retry; tell the user it failed.`);
}

// The fields of a pg error that never carry row data.
export function safeErrorFields(error: unknown): Record<string, string> {
  const e = (error ?? {}) as { name?: unknown; code?: unknown; table?: unknown; constraint?: unknown };
  const fields: Record<string, string> = {};
  if (typeof e.name === "string") fields.name = e.name;
  if (typeof e.code === "string") fields.code = e.code;
  if (typeof e.table === "string") fields.table = e.table;
  if (typeof e.constraint === "string") fields.constraint = e.constraint;
  return fields;
}
