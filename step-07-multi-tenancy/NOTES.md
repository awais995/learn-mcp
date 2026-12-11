# Step 07: Multi-tenancy

Live MCP URL: https://learn-mcp-step-07.awais-mcp.workers.dev/mcp

The full decision record (isolation models compared, the decision, the touchpoint inventory, SSO, and the cross-tenant results table) is in [TENANCY.md](TENANCY.md). These notes cover how this step is set up and what I tested on the live server.

## Where things live

| Thing | Name | Used for |
| --- | --- | --- |
| Worker | `learn-mcp-step-07` | the MCP server at `/mcp` |
| D1 | `learn-mcp-step-07-auth` | sign-in data only (users, companies, members, invitations, SSO providers) |
| Workers KV | `CACHE` | company settings cache, keys `org:<orgId>:settings` |
| Shared database | Neon branch `step-07` (from `step-06`), dev `step-07-dev` | shared-tier companies, plus the `tenants` table |
| Dedicated database | Neon project `stockroom-enterprise`, branches `step-07` and `step-07-dev` | enterprise-tier companies |
| Hyperdrive | `learn-mcp-step-07-db` (`HYPERDRIVE`), `learn-mcp-step-07-enterprise-db` (`HYPERDRIVE_ENTERPRISE`) | the Worker's only way to Neon, caching off |

Owner connection strings stay in git-ignored files: `.env.step-07` and `.env.dev` (each with `MIGRATION_DATABASE_URL` and `MIGRATION_DATABASE_URL_HYPERDRIVE_ENTERPRISE`).

## Commands I use

| Command | What it does |
| --- | --- |
| `npm test` | all tests, one file at a time against a Neon test branch |
| `npm run neon:migrate:all:dev` / `npm run neon:migrate:all:step07` | applies the same migrations to every tenant database |
| `npm run neon:tenant:step07 -- <orgId> enterprise HYPERDRIVE_ENTERPRISE` | moves an empty company to the dedicated tier |
| `npm run neon:seed:step07 -- <orgId>` | seeds a company with the demo sales, in the database its tier uses |
| `npm run auth:verify-email:remote -- <email>` | operator only: marks an email verified so an invitation can be accepted |
| `npx wrangler tail learn-mcp-step-07 --format pretty` | live log, including one `tenant_db` line per company transaction |

## Live test (deployed server, 2026-12-11)

- **Company A** (Claude): shared tier. **Company B** (ChatGPT): dedicated tier, in `stockroom-enterprise`.
- Each user saw only their own company's orders.
- B created order SO-1140. A asked for SO-1140 and found nothing.
- As a member of B, changing settings was refused with Forbidden (403). As an admin of A, it worked.
- A user in two companies reconnected and picked A, then B, then A. The company screen appeared once each time, with no loop.
- Which database each company reached: the `wrangler tail` log lines, the Hyperdrive query counters, and an order count per company in Neon's SQL Editor on each project.

Screenshots: `claude.png`, `chatgpt.png`, plus the numbered ones (`1_claude.png` to `18_loop_check.png`), `cloudflare_1-4.png` and `neon_1.png`.

## Isolation tests

`test/tenancy/cross-tenant.test.ts` runs 9 attacks twice (shared A against dedicated B, then the reverse): 18 of 18 pass. The table of attempts and results is in TENANCY.md, "How we prove it".

## Practice questions

Practice:  1D, 2B, 3A, 4C, 5B, 6D, 7C, 8A, 9B, 10C, 11A, 12B, 13D, 14A, 15D. 

## Reflection

1. What I learned

The most important thing I learned was that a company's identity should come from the authenticated user's session and database membership, not from a company ID provided by the user.

This is why our tools do not accept a company ID. Otherwise, someone could try to access another company's data by changing the ID. The server should identify the user's company securely and control access automatically.

I also learned that even when Company B has its own database, Row-Level Security is still important as an additional layer of protection.

2. What was hard, and how I got past it

One difficult moment was when some Neon tests failed and database connections started dropping. Initially, I thought there might be a problem with my code, but after checking, I realized it was a computing or resource issue rather than a coding mistake. I waited and tried again later, and the issue was eventually resolved. This taught me that not every test failure is caused by incorrect code; sometimes the development environment or available resources can also cause problems.

3. What I will learn next on my own

I want to understand SCIM off-boarding more deeply. I'll read the relevant documentation and explore how SCIM manages user accounts when employees leave a company.

One question I want to understand is: How can a system automatically remove a former employee's access from every company application without leaving security gaps?