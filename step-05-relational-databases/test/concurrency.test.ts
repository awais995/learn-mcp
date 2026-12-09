import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

type Answer = { period: { from?: string; to?: string }; rows: { month: string }[] };

describe("stateless server", () => {
  it("keeps 12 concurrent calls separate", async () => {
    const months = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(Date.UTC(2025, 11 + i, 1));
      return d.toISOString().slice(0, 7);
    });

    // Fire all 12 at once, each asking about a different month. Any state
    // shared between requests would show up as a reply for the wrong month.
    const replies = await Promise.all(
      months.map((month, i) =>
        callTool<Answer>("answer_business_question", { question: "monthly_revenue", from: `${month}-01`, to: `${month}-28` }, i),
      ),
    );
    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i);
      expect(reply.result.structuredContent.period.from).toBe(`${months[i]}-01`);
      for (const row of reply.result.structuredContent.rows) expect(row.month).toBe(months[i]);
    });
  });
});
