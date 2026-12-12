import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerRemoveMember } from "./tools/remove-member";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import type { TenantContext } from "./tenant";

// The factory: called once per request, so no two requests share a server
// or anything registered on it. Never move this McpServer to module scope.
// The sales data lives in Neon (src/db/client.ts), never here.
// ctx is the tenant context (company, user, role, tier, request id),
// resolved once for this request in src/tenant/resolve.ts. Every tool,
// resource and prompt receives it and touches only that company's data.
// notify is the handler's change notifier (see src/index.ts). Nothing
// announces a change yet.
export function createServer(_notify: ServerNotifier, ctx: TenantContext): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-08",
    version: "0.8.0",
  });

  // The sales tools: read-only, each a fixed query scoped to the company.
  registerDescribeSchema(server, ctx);
  registerAnswerBusinessQuestion(server, ctx);
  registerCompareDesigns(server, ctx);

  // Step 6: paging through orders and totals for a period, both read-only.
  registerListOrders(server, ctx);
  registerGetSalesSummary(server, ctx);

  // Step 6's one write: a new order and its lines, in one transaction.
  registerCreateOrder(server, ctx);

  // Admin-only: every caller sees it listed, and members get a clear 403.
  registerListCompanyMembers(server, ctx);

  // Step 7: the user's companies, and the company's own settings.
  registerListMyCompanies(server, ctx);
  registerGetCompanySettings(server, ctx);
  registerUpdateCompanySettings(server, ctx); // admins only

  // Step 7: admins invite and remove members (Better Auth's tables).
  registerInviteMember(server, ctx);
  registerRemoveMember(server, ctx);

  // Step 8: search by meaning over the company's policies and products.
  // Both read-only; both cite what they return, or abstain.
  registerSearchSalesPolicy(server, ctx);
  registerFindProducts(server, ctx);
  registerAddPolicyDocument(server, ctx); // admins only

  return server;
}
