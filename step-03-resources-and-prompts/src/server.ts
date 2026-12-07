import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory: called once per request, so no two requests share a server
// or anything registered on it. Never move this McpServer to module scope.
// The notes themselves live in Workers KV (src/notes/store.ts), never here.
// notify is the handler's change notifier (see src/index.ts): the write tools
// use it to tell listening clients that the list of note resources changed.
export function createServer(notify: ServerNotifier): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.3.0",
  });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notify);
  registerDeleteNote(server, notify);

  // Registering a resource also declares the resources capability, with
  // listChanged: true, in the server's discover result.
  registerNoteResources(server);

  // One prompt, which the person picks. Registering it declares the prompts
  // capability.
  registerSummarizeNotes(server);

  return server;
}
