import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanySettings, SettingsValues, updateSettings } from "../settings/store";
import type { TenantContext } from "../tenant";
import { describeSettings } from "./get-company-settings";
import { databaseFailure, forbidden } from "./errors";

// Only the three settings, each optional, at least one given. strictObject
// refuses anything else, such as a company.
const Input = SettingsValues.partial()
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { error: "Give at least one setting to change." });

export function registerUpdateCompanySettings(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the user's company's settings: currency (three-letter ISO code such as PKR), fiscal_year_start_month (1 to 12) and sales_threshold (the order total at or above which a sale counts as large). Give only the ones to change; the others stay as they are. Only company admins may use this. Confirm the new values with the user before calling it.",
      inputSchema: Input,
      outputSchema: CompanySettings,
      // Overwrites the company's settings (an update, not a delete), and the
      // same call twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (changes) => {
      if (ctx.role !== "admin") return forbidden("update_company_settings", "change the company's settings");
      let settings: CompanySettings;
      try {
        settings = await updateSettings(ctx, changes);
      } catch (error) {
        return databaseFailure("save the company settings", error);
      }
      return { content: [{ type: "text", text: `Saved. ${describeSettings(settings)}` }], structuredContent: settings };
    },
  );
}
