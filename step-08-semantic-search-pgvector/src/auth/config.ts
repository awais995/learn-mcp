import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

// Everything Better Auth needs from the Worker's environment. Keeping it to
// this small shape lets the Better Auth CLI build the same config in Node.js
// (see auth.cli.ts) to generate the D1 schema.
export type AuthEnv = {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  // Comma-separated origins of company identity providers Stockroom has
  // approved for SSO, such as https://acme.okta.com. Empty means none yet.
  SSO_IDP_ORIGINS?: string;
};

// The pages our Worker serves for the sign-in flow (src/auth/pages.ts).
export const PAGES = {
  signIn: "/sign-in",
  chooseCompany: "/choose-company",
  consent: "/consent",
  acceptInvitation: "/accept-invitation",
  companySso: "/company-sso",
} as const;

// How many companies the user belongs to, and whether they belong to one.
// Plain SQL on Better Auth's member table, so these work in any callback.
async function companyCount(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?").bind(userId).first<{ n: number }>();
  return row?.n ?? 0;
}

async function isMemberOf(db: D1Database, userId: string, orgId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first();
  return row !== null;
}

// The company an SSO sign-in came through, or null for any other sign-in.
// The provider is named by the callback URL (/sso/callback/<providerId> for
// OIDC, /sso/saml2/sp/acs/<providerId> for SAML), and its company is the
// organizationId it was registered for, never anything the IdP sends.
async function ssoProviderCompany(db: D1Database, path: string | undefined, providerId: unknown): Promise<string | null> {
  if (typeof providerId !== "string" || !path) return null;
  if (!path.startsWith("/sso/callback/") && !path.startsWith("/sso/saml2/sp/acs/")) return null;
  const row = await db
    .prepare('SELECT organizationId FROM "ssoProvider" WHERE providerId = ? AND domainVerified = 1')
    .bind(providerId)
    .first<{ organizationId: string | null }>();
  return row?.organizationId ?? null;
}

// The user's company if they have exactly one, otherwise null.
async function onlyCompany(db: D1Database, userId: string): Promise<string | null> {
  const rows = await db.prepare("SELECT organizationId FROM member WHERE userId = ? LIMIT 2").bind(userId).all<{ organizationId: string }>();
  return rows.results.length === 1 ? rows.results[0]!.organizationId : null;
}

export function authOptions(env: AuthEnv) {
  // A missing or short secret would make every signature and the stored
  // signing keys guessable. Fail at once, with a message that says how to fix it.
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it in .dev.vars locally, or with `npx cf workers secrets update BETTER_AUTH_SECRET` (in your own terminal) for the deployed Worker.",
    );
  }
  const mcpResource = new URL("/mcp", env.BETTER_AUTH_URL).toString();
  const idpOrigins = (env.SSO_IDP_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return {
    // The Worker's public URL (http://localhost:8787 in dev). Better Auth
    // mounts its routes under /api/auth, so the OAuth issuer is
    // <BETTER_AUTH_URL>/api/auth.
    baseURL: env.BETTER_AUTH_URL,

    // Signs session cookies, the signed OAuth query, and encrypts the JWT
    // signing keys stored in D1. A secret, so it lives in .dev.vars locally and
    // in `cf workers secrets update` when deployed, never in the code.
    secret: env.BETTER_AUTH_SECRET,

    // Origins Better Auth trusts besides its own. The SSO plugin only fetches
    // an identity provider's discovery document from a trusted origin, so
    // each company's IdP is approved here by Stockroom (the operator) before
    // its staff can sign in with it.
    trustedOrigins: idpOrigins,

    // D1 straight from the binding: Better Auth's built-in Kysely adapter
    // speaks D1, so no extra adapter or ORM is needed. Auth data only.
    database: env.AUTH_DB,

    // Email and password sign-in, so you need no outside app to test.
    // Verification is off because sending email needs an email provider: a
    // production gap to note, not to ship.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },

    // Workers keep nothing in memory between requests, so the rate limiter
    // counts attempts in D1 (its own rateLimit table) instead of in memory.
    rateLimit: {
      enabled: true,
      storage: "database",
    },

    // Cloudflare puts the caller's real IP in cf-connecting-ip. The rate
    // limiter needs it to count attempts per person, not for everyone at once.
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // jwt() exposes its own /token route for sessions. We don't want a second
    // way to get a token: only the OAuth token endpoint issues them.
    disabledPaths: ["/token"],

    hooks: {
      // Every SSO connection belongs to a company: refuse to register one
      // without an organizationId. (The SSO plugin itself checks that the
      // person registering it is an admin of that company.)
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sso/register" && !ctx.body?.organizationId) {
          throw new APIError("BAD_REQUEST", { message: "Register an SSO provider for a company: organizationId is required." });
        }
      }),
    },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On first sign-up we create a
          // personal company with the user as its admin. Not for someone
          // created by an SSO sign-in: the SSO plugin adds them to their
          // employer's company instead, as a member.
          after: async (user, ctx) => {
            if (!ctx) throw new Error("Creating a user outside a request is not supported");
            if (ctx.path.startsWith("/sso/")) return;
            const now = new Date();
            const org = await ctx.context.adapter.create<{ id: string }>({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                createdAt: now,
              },
            });
            await ctx.context.adapter.create({
              model: "member",
              data: { organizationId: org.id, userId: user.id, role: "admin", createdAt: now },
            });
          },
        },
      },
      session: {
        create: {
          // Start each sign-in with a company already chosen (the user's
          // oldest membership). On sign-up this runs before the personal
          // company exists, which consentReferenceId allows for.
          // A sign-in through a company's identity provider starts in THAT
          // company instead: its staff land where their employer's IdP vouched
          // for them. The SSO plugin adds the membership only after this
          // session exists, so this is a starting choice, not a grant: every
          // later step still checks the membership (shouldRedirect,
          // consentReferenceId, and resolveTenant on each /mcp request).
          before: async (session, ctx) => {
            const ssoCompany = await ssoProviderCompany(env.AUTH_DB, ctx?.path, ctx?.params?.providerId);
            if (ssoCompany) return { data: { ...session, activeOrganizationId: ssoCompany } };
            const first = await env.AUTH_DB.prepare(
              "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1",
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();
            return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can verify a token without a database call.
      // The keys are created on first use and stored, encrypted, in D1.
      // disableSettingJwtHeader: don't hand a JWT to ordinary session requests.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants) with roles. The creator of a company is an admin;
      // everyone else joins as a member, or as the role an admin invited them
      // with (invite_member, step 7).
      // requireEmailVerificationOnInvitation: the server sends no email, so the
      // invitation link itself proves nothing. Only a signed-in user whose
      // email is VERIFIED and equals the invited one may accept (the plugin
      // checks both). See TENANCY.md for what that means today.
      organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

      // The OAuth 2.1 authorization server for MCP. It is the only OAuth
      // provider: never add oauthProvider() beside it.
      mcp({
        // The protected resource: tokens are minted for this URL only
        // (their audience), and it is published at
        // /.well-known/oauth-protected-resource.
        resource: mcpResource,

        // Where to send the user to sign in, and to approve the app.
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,

        // After sign-in, a user with more than one company picks the one this
        // connection is for. The choice becomes the consent's reference ID.
        postLogin: {
          page: PAGES.chooseCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            if ((await companyCount(env.AUTH_DB, user.id)) <= 1) return false;
            if (!isContinuation) return true;
            // Coming back from the picker proves nothing by itself: check
            // that the chosen company really is one of theirs.
            const chosen = session.activeOrganizationId;
            return !(typeof chosen === "string" && (await isMemberOf(env.AUTH_DB, user.id, chosen)));
          },
          consentReferenceId: async ({ user, session }) => {
            const chosen = session.activeOrganizationId;
            if (typeof chosen === "string" && (await isMemberOf(env.AUTH_DB, user.id, chosen))) return chosen;
            // A brand-new user's first session is created before their
            // personal company exists, so it has no active company yet. With
            // exactly one company there is nothing to choose: use it.
            const only = await onlyCompany(env.AUTH_DB, user.id);
            if (only) return only;
            // Someone who signed in through SSO while an invitation to that
            // company was waiting is not added automatically (the SSO plugin
            // leaves the invitation to them), so they may have no company yet.
            if ((await companyCount(env.AUTH_DB, user.id)) === 0) {
              throw new APIError("FORBIDDEN", { message: "You aren't in any company yet. If you were invited, accept the invitation first, then connect again." });
            }
            throw new APIError("BAD_REQUEST", { message: "Choose a company before connecting." });
          },
        },

        // Put the chosen company in the token as org_id. /mcp reads the
        // company only from here, never from a tool argument. The role is
        // NOT put in the token: it is looked up on every request instead, so
        // a demotion takes effect at once.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),

        // Dynamic Client Registration: the fallback the 2026-07-28 spec still
        // allows (deprecated) for clients that don't support CIMD yet. Open
        // registration is needed because the client has no account with us.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Treat a client with a localhost or custom-scheme callback as a
        // native app, so desktop tools can register without weakening the
        // rules for web clients.
        clientRegistrationDefaultApplicationType: "infer",
      }),

      // Single sign-on: a company admin registers the company's own identity
      // provider (OIDC, such as Okta or Microsoft Entra ID, or SAML), and its
      // staff sign in with their work accounts. SSO only proves who someone
      // is; what they may do is still decided here: their role in the
      // company, re-read on every /mcp request.
      sso({
        // Staff who sign in through their company's provider join that
        // company as members, never admins. An existing admin can promote them.
        organizationProvisioning: { defaultRole: "member" },
        // A provider can't sign anyone in until the company proves it owns the
        // email domain with a DNS TXT record. Without this, anyone could
        // register a provider for "bank.com" and claim its staff's accounts.
        domainVerification: { enabled: true },
        // At most 3 providers per admin: plenty for a company, and a cap on abuse.
        providersLimit: 3,
        // trustEmailVerified stays off (the default). With it on, a company's
        // IdP could claim someone ELSE's address is verified and take over
        // that person's existing account. So SSO users' emails stay
        // unverified here, and an existing password account is linked to an
        // SSO sign-in only if its own email is already verified (Better
        // Auth's requireLocalEmailVerified, on by default).
      }),

      // Client ID Metadata Documents: the preferred way for a client to
      // identify itself. Its client_id is a URL we fetch (see cimd-fetch.ts).
      // Installing it adds client_id_metadata_document_supported: true to the
      // authorization server metadata.
      cimd({
        fetchClientMetadataResource,
        // The MCP 2026-07-28 rules: the document must name the client and
        // list its redirect URIs.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}
