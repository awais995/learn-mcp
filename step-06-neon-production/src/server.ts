import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

// The factory: called once per request, so no two requests share a server
// or anything registered on it. Never move this McpServer to module scope.
// The sales data lives in Neon (src/db/client.ts), never here.
// caller is who is calling (user, company, role), verified for this request
// in src/auth/protect-mcp.ts. Every tool receives it and reads only that
// company's rows.
// notify is the handler's change notifier (see src/index.ts). Nothing
// announces a change yet.
export function createServer(_notify: ServerNotifier, caller: Caller): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.6.0",
  });

  // The sales tools: read-only, each a fixed query scoped to the company.
  registerDescribeSchema(server, caller);
  registerAnswerBusinessQuestion(server, caller);
  registerCompareDesigns(server, caller);

  // Step 6: paging through orders and totals for a period, both read-only.
  registerListOrders(server, caller);
  registerGetSalesSummary(server, caller);

  // Step 6's one write: a new order and its lines, in one transaction.
  registerCreateOrder(server, caller);

  // Admin-only: every caller sees it listed, and members get a clear 403.
  registerListCompanyMembers(server, caller);

  return server;
}
