# Tenancy decision record: Stockroom sales server (step 7)

Status: **decided** (2026-12-11). Owner: Awais (Stockroom's FDE).

## Context

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve all of them, and a single cross-company leak would end the business.

What steps 4 to 6 already give us:

- The company (`org_id`) comes only from the verified access token, chosen on the company picker when the user connects (`src/auth/config.ts`, `customAccessTokenClaims`).
- Membership and role are re-read from D1's `member` table on every `/mcp` request (`src/auth/protect-mcp.ts`), so a removal or demotion takes effect on the next call, not when the token expires.
- Every business row in Neon carries `org_id`, and row-level security (migration 0008) is enabled and forced on all ten tables that hold company rows.
- The Worker connects through Hyperdrive (query caching off) as `stockroom_app`, a role without `BYPASSRLS`. The company is set per transaction with `set_config('app.tenant_id', $1, true)` in exactly one place, `forTenant()` in `src/db/client.ts`.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), and field guide checklists F7 and F9.

## The three isolation models compared

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database or Neon project per tenant** (silo) |
| --- | --- | --- | --- |
| **Isolation** | Postgres filters every row by the company set for the transaction. A query that forgets `WHERE org_id = $1` still sees only that company's rows, and a query with no company set sees nothing (fails closed). The risk is a bug in the one place that sets the company, or a role with `BYPASSRLS`. | The connection's `search_path` decides the tenant. A forgotten filter reads whichever schema the connection points at, so isolation rests on setting `search_path` correctly on every pooled connection. Weaker than RLS in practice. | Strongest. Another company's rows aren't in the database at all. Isolation rests on the router picking the right connection, and a wrong pick exposes a whole database. |
| **Cost per extra company** | A few rows. Near zero. | A set of tables. Low money cost, real operational cost. | A whole database, often with its own compute. With a Neon project per tenant, an idle project scales to zero and costs little, but each one counts against the plan's project limit. |
| **Migrations** | One migration, run once. | The same migration once per schema. Easy to drift, and thousands of schemas strain the catalog. | The same migration once per database. Needs a runner that loops over every tenant database and reports which ones failed. |
| **Noisy neighbours** | One company's heavy queries slow everyone on the shared compute. Handled with per-company limits (step 11 rate limits, step 20 plans). | Same as shared: one database, one compute. | Solved with a Neon project per tenant (own compute that scales on its own). **Not** solved by a second database inside the same Neon branch, which shares that branch's compute. |
| **Backups and restore** | Point-in-time restore covers everyone at once. Restoring one company means extracting its rows by `org_id`. | Same database, so one restore for all. Neon notes this limits per-customer restore. | Per-company point-in-time restore, its own backup schedule, without touching other tenants. |
| **Export and deletion** | By `org_id`, through the same policies. Deletion must leave zero rows in every table. | Copy or drop one schema. | Copy or drop one database or project. The cleanest offboarding. |
| **Compliance and residency** | All companies' data sits in one region and one database. Hard to promise "your data only in country X". | Same region as everyone else. | A Neon project can be placed in the region a contract requires, with its own access controls and audit trail. |

## Decision

1. **Every company starts in shared tables with row-level security** (the `shared` tier). It costs least, needs one migration and fails closed when code forgets a filter. This is the book's rule: start every company in shared tables, and move one only for a reason you can write down.
2. **An `enterprise` tier gets a dedicated Neon database** behind the same server, for a written reason: a contract that requires its own database, its own backup schedule or a specific region, or a size that would slow the shared tier. Stockroom's large retailer is the first, because its contract requires its own database.
3. **Schema per tenant is rejected.** It adds migration and catalog cost without the isolation, restore or residency benefits of a separate database, and its safety rests on `search_path`, which a pooled connection can carry over.
4. **The dedicated database keeps row-level security too.** It runs the same numbered migrations, so the tenant is still set per transaction there. That is defence in depth: if the router ever sent company A to company B's database, RLS would still show no rows.
5. **Tools never know the tier.** A tenant router is the one place that turns a tenant context into a connection. Tools keep calling `forTenant(ctx, fn)`.
6. **Hyperdrive caching is off** for every config: the shared one and each dedicated one.

### Where the enterprise database lives

**Decided (2026-12-11): its own Neon project** (for example `stockroom-enterprise`), with a `step-07` branch so it follows the one-branch-per-step rule. This gives it its own compute, point-in-time restore and region, which is what an enterprise customer pays for. It needs its own owner connection string for migrations (in a git-ignored file) and its own Hyperdrive config with caching off.

Rejected: a second database inside the current project. It would keep the rows apart but share compute and restore with the shared tier, so it would not solve noisy neighbours, per-company restore or residency.

### Costs we accept

- A tenant registry and a router, and a migration runner that loops over every tenant database.
- One extra Hyperdrive config per dedicated company, and an allowlist of their binding names.
- Shared-tier noisy neighbours until per-company limits arrive (steps 11 and 20).

## Where the server touches company data today, and how each gets the tenant context

Inventory of the step 6 code that step 7 starts from. "ctx" means the tenant context `{ orgId, userId, role, tier, requestId }` that the new tenant module resolves once per request.

### 1. The request boundary

| Place | Today | Plan |
| --- | --- | --- |
| `src/auth/protect-mcp.ts` (`withCaller`) | Reads `sub` and `org_id` from the verified JWT, re-reads the role from D1 `member`, builds `Caller { userId, orgId, role }`. | Moves into `src/tenant/` as `resolveTenant()`. Adds `tier` (from the tenant registry) and a `requestId`. Refuses with 403 when the claim is missing, the membership is gone or the company is closed. Still the **only** place a tenant is read. |
| `src/auth/caller.ts` | `Caller` travels in the SDK's `authInfo.extra`. | Becomes `TenantContext`. Same transport. `callerFromAuthInfo` still throws if it is missing. |
| `src/server.ts` (`createServer`) | Passes `caller` to each `register*` function. | Passes `ctx` instead. Built per request, never at module level. |
| `src/auth/config.ts` | `customAccessTokenClaims` puts the picked company in the token as `org_id`. The picker (`postLogin`) checks membership. | Unchanged for prompt 3. Prompt 5 makes `remove_member` delete the person's refresh tokens and consents for that company (F9). |

### 2. Tools (all seven read or write company data)

| Tool | Data | Today | Plan |
| --- | --- | --- | --- |
| `describe_schema` | Neon, row counts | `forTenant(caller)` plus `org_id = $1` | `forTenant(ctx)`. The router picks the database. |
| `answer_business_question` | Neon, sales | same | same |
| `compare_designs` | Neon, staging and 3NF tables | same | same |
| `list_orders` | Neon, orders | same. The cursor holds the filters only. | same, and **the cursor also records the company and the user**, and is refused on any mismatch (F9, page handles). |
| `get_sales_summary` | Neon, orders | same | same |
| `create_order` | Neon write, `created_by = userId` | same | same. `userId` comes from `ctx`, never from input. |
| `list_company_members` (admin) | D1 `member` and `user` | `WHERE organizationId = caller.orgId`. Offset cursor. | Reads `ctx.orgId` and `ctx.role`. D1 has no RLS, so a test checks that every D1 query filters by the company. The cursor is bound to the company. |

No tool takes `org_id`, `user_id` or a company name as input. Their input schemas are strict `z.object`s, so an extra `org_id` argument is rejected. Prompt 3 adds a test for that on every tool.

New in step 7: `list_my_companies` (D1, only `ctx.userId`'s memberships), `get_company_settings`, `update_company_settings` (admin), `invite_member` and `remove_member` (admin). Each gets `ctx` the same way.

### 3. Resources and prompts

There are none since step 5 replaced the notes. If one is added, it is registered in `createServer` with `ctx`, its URI never carries a company, and any list or read result that depends on the caller is returned with `cacheScope: "private"`.

### 4. Databases

| Store | Today | Plan |
| --- | --- | --- |
| Neon, shared (step-07 branch) | `forTenant` sets `app.tenant_id` per transaction, RLS forced on ten tables. | Unchanged for the shared tier. Gains a `tenants` table (`org_id`, `tier`, `database_binding`) under the same RLS, and a `company_settings` table. |
| Neon, dedicated | None. | Same migrations, same RLS. Reached through its own Hyperdrive binding, chosen by the router from an allowlist of binding names (never a string from data turned into an arbitrary `env` lookup). |
| D1 (`AUTH_DB`) | Auth data only: users, members, companies, tokens. | Still auth only. Every query filters by `ctx.orgId` or `ctx.userId`. Invitations and removals go through Better Auth's adapter inside the tenant context. |
| Owner scripts (`scripts/`) | Seed, demo and copy scripts set the company through `scripts/tenant.ts`. Migrations run on one branch. | The company comes from the operator's command line, not from a tool. `migrate` gains an "every tenant database" mode. |

### 5. Workers KV

No KV binding since step 5. Step 7 adds one for the settings cache. Every key is built with `tenantKey(ctx, ...parts)`, which produces `org:<orgId>:...` (for example `org:<orgId>:settings`), and is cleared on update. No other code builds a key by hand.

### 6. Logs

| Log event | File | Today | Plan |
| --- | --- | --- | --- |
| `db_client_error`, `db_connect_failed`, `db_close_failed` | `src/db/client.ts` | Message only, no company. | Add `requestId` so a failure can be traced to a call. No row data. |
| `tool_db_error` | `src/tools/errors.ts` | SQLSTATE, table and constraint only. | Add `orgId` and `requestId`. |
| `tool_auth_db_error` | `list-company-members.ts` | Safe fields only. | same |
| *(missing)* one line per tool call | none | No per-call line. | One line per call, including refusals: `orgId`, `userId`, client, tool, outcome, duration, `requestId`. Never the token, the inputs or the result (F9). |

### 7. Background work (later steps)

Nothing runs in the background yet. Step 7 adds `TenantEnvelope { orgId, userId, requestId }` and `tenantObjectName(ctx)` so queues, Workflows, tasks, events and Durable Objects (steps 11 to 15) carry the company from their first line, and each handler re-checks membership and role before it acts.

## How the routing works (built in prompt 4)

- **Registry.** `public.tenants` (migration 0009) in the shared database: `org_id`, `tier` (`shared` or `enterprise`) and `database_binding`. A company with no row is shared. The table is under the same forced RLS, so the connector reads only its own company's row. A CHECK keeps tier and binding consistent. Only the operator script `npm run neon:tenant:<dev|step07>` writes it, and it refuses to move a company that still has orders in the database it would leave.
- **Allowlist.** `src/tenant/databases.ts` lists the dedicated Hyperdrive bindings (`HYPERDRIVE_ENTERPRISE`). The router never turns a name from the database into an `env` lookup unless it is on that list, and `wrangler types` makes each allowlisted name a typed binding.
- **Router.** `resolveTenant()` reads the tier and binding once per request (`src/tenant/registry.ts`). `forTenant(ctx, fn)` asks `connectionStringFor(ctx)` (`src/tenant/router.ts`) for the connection, then sets the company for one transaction as before. Any bad route throws, and nothing falls back to the shared database. Tools still call only `forTenant(ctx, fn)`, and a test fails if any file in `src/tools/` or `src/sales/` mentions the tier, the binding or the router.
- **Migrations.** `npm run neon:migrate:all:<dev|step07>` runs the same numbered files on the shared database and every allowlisted dedicated database (owner strings `MIGRATION_DATABASE_URL` and `MIGRATION_DATABASE_URL_<BINDING>`). It refuses to start if one is missing or two point at the same database, carries on past a failure and lists what failed.

## Company settings, members and switching (built in prompt 5)

- **Switching.** There is no switch-company tool. A token speaks for the one company picked on the company screen when the app connected, for its whole life. `list_my_companies` lists the user's companies, marks the current one, and tells them to disconnect and reconnect the app to work in another.
- **Settings.** `company_settings` (migration 0010) holds currency, fiscal year start month and the large-sale threshold. It lives in each company's own tenant database under the same forced RLS, so an enterprise company's settings sit in its dedicated database. Reads are cached in Workers KV under `tenantKey(ctx, "settings")` (`org:<orgId>:settings`) for at most 5 minutes. `update_company_settings` (admins only) locks the row, saves, then deletes the cache entry. KV is eventually consistent, so another Cloudflare location may serve the old values for up to about a minute after an update. A company with no row gets the defaults, reported with `is_default: true`.
- **Members.** `invite_member` and `remove_member` are admin-only and check the role themselves, because Better Auth's organization endpoints expect a browser session, not the connector's OAuth token. They write through Better Auth's own database adapter, always for the company in the verified token. `remove_member` deletes the membership and the person's refresh tokens, access-token records and consents for that company. Their next `/mcp` call is refused, because membership is re-read on every request. An admin can't remove themselves.

### Limit: invitations need a verified email, and this server sends no email

The server sends no email. An invitation is a link that `invite_member` gives the admin, who passes it on themselves, so **the link proves nothing about who opens it**. The invitee accepts on `/accept-invitation`, signed in, through the organization plugin's own endpoint, and the plugin is configured with `requireEmailVerificationOnInvitation: true`. Acceptance therefore needs both of these:

1. The signed-in user's email equals the invited email (case-insensitive).
2. That email is **verified**.

Email-and-password accounts are created with `requireEmailVerification: false` and never verified, because verifying needs an email provider. So today an invitation can be accepted only by:

- an account the **operator** marks verified with `npm run auth:verify-email:<local|remote> -- <email>`, after confirming outside Stockroom that the person controls that mailbox.

Staff who sign in through their company's SSO don't need an invitation to *that* company: the provider adds them (next section). Their email is still not marked verified, on purpose, so an invitation to another company needs the operator check too.

Before real customers use invitations, add an email provider and turn on email verification. Until then, never run the verify script for an address you haven't checked: whoever registered that address could accept any invitation sent to it.

## Company sign-in (SSO) (built in prompt 6)

### Linking a company's identity provider

1. **Stockroom (the operator)** adds the IdP's origin, such as `https://dev-123456.okta.com`, to `SSO_IDP_ORIGINS` in `wrangler.jsonc` and redeploys. The SSO plugin fetches discovery documents, keys and tokens only from trusted origins, so no company can point the server at an arbitrary URL.
2. **A company admin** creates an OIDC app in their IdP, opens `/company-sso` on the server, signs in, picks the company and registers the provider: a provider ID, the issuer URL, the staff email domain, and the client ID and secret. Better Auth's `/sso/register` refuses anyone who isn't an admin of that company, and our hook refuses a provider with no company. The page shows the redirect URI to paste into the IdP: `<server>/api/auth/sso/callback/<providerId>`.
3. **The admin proves the company owns the domain.** They add the TXT record the page shows (`_better-auth-token-<providerId>.<domain>`), then press **Check**. Until then the provider can't sign anyone in. Without this proof, anyone could register a provider for `bank.com` and claim its staff. For local testing with a made-up domain, `npm run auth:sso:verify-domain:local -- <providerId>` marks it verified in the local D1 only. There is deliberately no remote version.

### What happens when staff sign in

Claude or ChatGPT starts the usual OAuth flow. On `/sign-in` the person uses **Sign in with your company**, and Better Auth finds the provider from the email's domain and sends them to the IdP. When they come back to `/api/auth/sso/callback/<providerId>`, these things happen in order:

1. Better Auth checks the ID token's signature, issuer and audience.
2. It finds or creates the user.
3. The provider's `organizationId`, and never anything the IdP sends, decides the company. The person joins it with role **member** (`organizationProvisioning.defaultRole`). An existing member keeps the role they already have, and an admin can promote them with the usual tools.
4. Our session hook makes that company the session's active company.
5. The OAuth flow carries on. A person with one company goes straight to consent, and the token carries `org_id` = that company. From there it is the same as any other connection. `resolveTenant` re-reads the role from the `member` table on every request, and `tierOf` routes an enterprise company's SSO staff to its dedicated database. No tool knows or cares how the person signed in.

`test/tenancy/sso.test.ts` runs all of this against a pretend IdP (`test/fake-idp.ts`).

### How this differs from the step 4 setup

| | Step 4 | Step 7 |
| --- | --- | --- |
| Plugin and rules | Installed: a provider needs a company and an admin, the domain must be verified, and new staff are members | Same rules, kept |
| Linking a provider | No way to do it except raw API calls with a browser cookie | The `/company-sso` page, the DNS proof, and a local-only verify script |
| Tested | Only the refusals (no company, member, unverified domain) | The whole sign-in against a fake IdP, through to a tool call with the token |
| Where staff land | The token's company came from the company screen, which defaulted to the user's oldest company | The session starts in the IdP's company, so staff land there, and the company screen starts on it |
| Company identity after sign-in | The `Caller` object, read in each tool | The tenant context (`orgId`, `userId`, `role`, `tier`, `database`), resolved once per request and routed per tier |
| Existing password accounts | Not considered | Linked only if their email is already verified, and the sign-in page explains a refusal |

### Someone who belongs to two companies

One person is one user in D1, with one membership row and role per company. Say Umar is an admin of his own company and a member of Acme through Acme's IdP.

- **A token speaks for exactly one company.** It holds one `org_id`, chosen when the app connects. After Acme's SSO the company screen appears, because Umar has two companies, and it starts on Acme. Whatever he picks is checked against his memberships before the token is issued.
- **Roles don't travel.** He is an admin in his own company and a member at Acme. The role comes from the membership of the token's company on every request.
- **Switching means reconnecting.** `list_my_companies` lists both companies and marks the current one. No tool changes the company a token speaks for.
- **Removal is per company.** Removing him from Acme doesn't touch his own company.
- **Linking an existing account needs a verified email.** If Umar first signed up with a password at his work address, SSO attaches to that account only if its email is already verified. Otherwise whoever signed up first with that address would inherit the real person's company access. Until then he gets "account not linked" on the sign-in page.

### Limits

- **No SCIM, so the IdP doesn't remove people here.** Disabling someone in the IdP stops new sign-ins, but their Stockroom membership and current tokens stay until an admin runs `remove_member`. Removing them only in Stockroom isn't enough either: while the IdP still vouches for them, their next SSO sign-in adds them back as a member (tested). Off-boarding needs both steps, until SCIM provisioning is added.
- **SSO isn't enforced.** A member with a password account can still connect to the SSO company with the password. Enforcing "staff of Acme must use Acme's IdP" needs a per-company setting and a break-glass admin. It is a later step.
- **The client secret is stored in D1 as plain JSON** in the `ssoProvider` row. D1 is encrypted at rest, but anyone with access to the database can read it. Prefer an IdP app with a narrow scope, and rotate the secret if D1 access leaks.
- **A pending invitation blocks automatic joining.** If someone has a pending invitation to the company, the plugin leaves joining to the invitation. With no other company, connecting tells them to accept it first.

## How we prove it

`test/tenancy/cross-tenant.test.ts` (prompt 7) sets up two companies through the real sign-in flow, one on the shared tier and one with its own database. Each gets the demo sales plus rows only it has, named after it ("Zulu1 Secret Ltd", order `ZULU1-1`), its own settings, and a KV cache entry. Then company A tries every way in to company B. The whole suite runs **twice**: shared-tier A against dedicated-tier B, then dedicated-tier A against shared-tier B. It runs with `npm test`. "Nothing of B's" means none of B's word, company ID, user ID or email appears anywhere in the reply.

| # | Attempt by company A | Expected | Result (both runs) |
| --- | --- | --- | --- |
| 1 | Every tool with valid arguments: `describe_schema`, all 10 questions, all 4 comparisons, all 3 summaries, `list_company_members`, `list_my_companies`, `get_company_settings` | Answers about A only, with nothing of B's. A's settings are A's own | Pass |
| 2 | Page through every `list_orders` page | Exactly A's 140 orders, never B's `ZULU1-1` | Pass |
| 3 | Guess B's order number, customer email, customer name or product in `list_orders` filters | Empty list | Pass |
| 4 | `create_order` with B's customer, or with B's product | Refused ("No customer…" / unknown product). B's order count unchanged, and nothing of B's in the message beyond what A typed | Pass |
| 5 | Replay a `list_orders` cursor that B received | Refused: "made for another company or user" | Pass |
| 6 | Resources and prompts: `resources/list`, `resources/read note://<B>/…`, `prompts/list`, `prompts/get summarize_notes` | JSON-RPC error: this server has no resources or prompts since step 6, so tools are the only way in | Pass |
| 7 | KV: A updates its settings | Only `org:<A>:settings` is cleared, and B's cached entry is byte-for-byte unchanged. A company ID containing `:` can't build a key | Pass |
| 8 | Any `org_id` table the connector role can read, queried as A **with no WHERE clause**, in **both** databases | Every row RLS lets through is A's. With no company set, zero rows | Pass |
| 9 | Switch to B: `organization/set-active` with B's ID, the full connect flow picking B, a tool argument `org_id: B`, a token with `org_id` edited to B | Refused at each step, and the edited token gets 401 (bad signature) | Pass |
| 10 | Join B as a member (data visible), then be removed by B's admin | Next call is 403 with nothing of B's, reconnecting to B fails, and A's own company still works | Pass |

**18 of 18 pass** (9 tests covering the 10 attempts, × 2 runs) in the cloud copy on local Postgres 16, with the full suite at 277 of 277.

**Does the suite catch real bugs?** Two were planted, one at a time, then reverted:
- Removing the company and user check from the cursor failed attack 5 in both runs.
- Skipping the per-request membership check in `resolveTenant` (trusting the token alone) failed attack 10 in both runs.

The earlier data-matrix and query-check tests (step 6) still catch a tool query with its `org_id` filter removed, and a policy with `WITH CHECK (true)`.

**Found while writing it:** `list_orders` cursors recorded only the filters, although the touchpoint table above said they record the company and user. They now carry both, and a mismatch is refused. A cursor isn't signed. Editing one can only move where A's own page starts, because the query and RLS use the company from the verified token, never the cursor.

## Known limits

- A removed member's access token stays cryptographically valid until it expires. The server closes that gap by re-checking membership on every request. It does not depend on the token running out.
- D1 has no row-level security, so isolation there rests on every auth query filtering by the company. A test checks that.
- The router is a single point of trust for the enterprise tier. RLS inside the dedicated database is the backstop.
