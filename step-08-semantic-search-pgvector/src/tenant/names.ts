import { z } from "zod";
import type { TenantContext } from "./context";

// Tenant-scoped names. Every KV key, Durable Object name, cache entry and
// background message the server makes starts with the company, built here
// from the verified context, so two companies can never share one. No other
// code builds such a name by hand.

// One part of a key. A ":" would let a part pretend to be a separator
// ("settings:org:other" ...), so parts may not contain one, and may not be
// empty, which would make two different keys collide.
function checkPart(part: string): string {
  if (part.length === 0) throw new Error("A tenant key part can't be empty");
  if (part.includes(":")) throw new Error(`A tenant key part can't contain ":" (got "${part}")`);
  return part;
}

// A Workers KV key in the caller's company: tenantKey(ctx, "settings")
// gives "org:<orgId>:settings". Company-wide by design; put the user in the
// parts (tenantKey(ctx, "user", ctx.userId, "draft")) for per-person data.
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

// A Durable Object name. Per person by default ("org:<orgId>:user:<userId>"),
// for drafts and rate limits; "company" gives one object for the whole
// company ("org:<orgId>"), for company-wide counters and quotas. Never built
// from tool input.
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  const org = `org:${checkPart(ctx.orgId)}`;
  return scope === "company" ? org : `${org}:user:${checkPart(ctx.userId)}`;
}

// What every queue message, Workflow run, task and event carries from step
// 11 on: the company and person it acts for, and the request that started
// it. Only ids: never the role, because a handler that runs later must
// re-check the person's CURRENT membership and role before it acts.
export const TenantEnvelope = z.strictObject({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

export function toEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

// For a handler that receives a message: refuses anything that isn't a
// complete envelope rather than guessing a company.
export function parseEnvelope(value: unknown): TenantEnvelope {
  return TenantEnvelope.parse(value);
}
