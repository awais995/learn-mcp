import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

// The factory: called once per request, so no two requests share a server
// or anything registered on it. Never move this McpServer to module scope.
// The sales data lives in Neon (src/db/client.ts), never here.
// caller is who is calling (user, company, role), verified for this request
// in src/auth/protect-mcp.ts. Every tool receives it and reads only that
// company's rows.
// notify is the handler's change notifier (see src/index.ts). Step 5's tools
// only read, so nothing announces a change yet.
export function createServer(_notify: ServerNotifier, caller: Caller): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.5.0",
  });

  // The sales tools: read-only, each a fixed query scoped to the company.
  registerDescribeSchema(server, caller);
  registerAnswerBusinessQuestion(server, caller);
  registerCompareDesigns(server, caller);

  // Admin-only: every caller sees it listed, and members get a clear 403.
  registerListCompanyMembers(server, caller);

  return server;
}
