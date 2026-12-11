import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanySettings, getSettings } from "../settings/store";
import type { TenantContext } from "../tenant";
import { databaseFailure } from "./errors";

const Input = z.strictObject({});

export function describeSettings(s: CompanySettings): string {
  const month = new Date(Date.UTC(2000, s.fiscal_year_start_month - 1, 1)).toLocaleString("en", { month: "long", timeZone: "UTC" });
  const head = s.is_default ? "No admin has set the company's settings yet, so these are the defaults:" : "The company's settings:";
  return `${head}\n- Currency: ${s.currency}\n- Financial year starts: ${month}\n- Large-sale threshold: ${s.sales_threshold.toFixed(2)} ${s.currency}`;
}

export function registerGetCompanySettings(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the user's company's settings: the currency it reports in, the month its financial year starts, and the order total at or above which it counts a sale as large. Use it before answering questions that depend on them, such as 'this financial year' or 'large sales'. If is_default is true, no admin has set them yet: say so. The currency is a label: sales amounts are stored as entered and not converted.",
      inputSchema: Input,
      outputSchema: CompanySettings,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let settings: CompanySettings;
      try {
        settings = await getSettings(ctx);
      } catch (error) {
        return databaseFailure("read the company settings", error);
      }
      return { content: [{ type: "text", text: describeSettings(settings) }], structuredContent: settings };
    },
  );
}
