import { env } from "cloudflare:workers";
import { DatabaseUnavailableError } from "../db/client";
import type { Role, TenantContext } from "./context";
import { tierOf } from "./registry";

// The one place a tenant is read. Everything else receives the TenantContext
// this returns, and nothing else looks at token claims, headers or tool
// arguments to decide which company a call is for.

// What a verified token gives us. requireMcpAuth has already checked the
// signature, issuer, audience (this server's /mcp) and expiry.
export type VerifiedClaims = { sub?: unknown; org_id?: unknown };

export type TenantResolution =
  | { ok: true; ctx: TenantContext }
  | { ok: false; status: 403 | 503; message: string };

export async function resolveTenant(claims: VerifiedClaims): Promise<TenantResolution> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) {
    return refuse("This connection has no company. Disconnect the app and connect it again.");
  }

  // Membership decides WHICH company's data this call may touch; the role
  // decides WHAT it may do there. Both are read now, on every request, not
  // from the token: the token stays valid for a while after a removal or a
  // demotion, and we don't wait for it to run out.
  const membership = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!membership) {
    return refuse("You are no longer a member of the company this connection is for.");
  }

  // Which database this company's data lives in. If the shared database
  // can't be reached we can't know, so refuse rather than guess a tier.
  let placement: Awaited<ReturnType<typeof tierOf>>;
  try {
    placement = await tierOf(orgId);
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      return { ok: false, status: 503, message: "The sales database is unavailable right now. Try again shortly." };
    }
    throw error;
  }

  return {
    ok: true,
    ctx: Object.freeze({
      orgId,
      userId,
      role: toRole(membership.role),
      tier: placement.tier,
      database: placement.database,
      requestId: crypto.randomUUID(),
    }),
  };
}

// Better Auth's roles mapped to ours. The creator of a company is an admin
// (creatorRole in src/auth/config.ts); "owner" is Better Auth's built-in top
// role, which we treat as admin. Anything else gets the least rights.
export function toRole(memberRole: string): Role {
  return memberRole === "admin" || memberRole === "owner" ? "admin" : "member";
}

function refuse(message: string): TenantResolution {
  return { ok: false, status: 403, message };
}
