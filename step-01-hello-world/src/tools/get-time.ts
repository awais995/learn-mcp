import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Intl.DateTimeFormat throws a RangeError for an unknown zone, which is the
// simplest reliable check for a valid IANA name in the Workers runtime.
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('An IANA time zone name, for example "Asia/Karachi" or "America/New_York". Leave it out for UTC.'),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  iso: z.string().describe("The current instant in ISO 8601 format, in UTC."),
  local: z.string().describe("The current date and time in that time zone, human-readable."),
});

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        'Get the current date and time, in UTC or in a given IANA time zone. Use this when the user asks what time or date it is anywhere. For a city, pass its IANA zone (Lahore → "Asia/Karachi").',
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";

      // A recoverable error: the model can read it and retry with a valid zone.
      if (!isValidTimeZone(zone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Use a name like "Asia/Karachi" or "Europe/London", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);

      const output = { timezone: zone, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `It is ${local} (${zone}).` }],
        structuredContent: output,
      };
    },
  );
}
