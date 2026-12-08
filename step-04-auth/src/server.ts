import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

// The factory: called once per request, so no two requests share a server
// or anything registered on it. Never move this McpServer to module scope.
// The notes themselves live in Workers KV (src/notes/store.ts), never here.
// notify is the handler's change notifier (see src/index.ts): the write tools
// use it to tell listening clients that the list of note resources changed.
// caller is who is calling (user, company, role), verified for this request
// in src/auth/protect-mcp.ts. Every tool, resource and prompt receives it.
export function createServer(notify: ServerNotifier, caller: Caller): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.3.0",
  });

  registerListNotes(server, caller);
  registerGetNote(server, caller);
  registerCreateNote(server, caller, notify);
  registerDeleteNote(server, caller, notify);

  // Admin-only: every caller sees it listed, and members get a clear 403.
  registerListCompanyMembers(server, caller);

  // Registering a resource also declares the resources capability, with
  // listChanged: true, in the server's discover result.
  registerNoteResources(server, caller);

  // One prompt, which the person picks. Registering it declares the prompts
  // capability.
  registerSummarizeNotes(server, caller);

  return server;
}
