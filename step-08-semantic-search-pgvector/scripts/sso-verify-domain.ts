// OPERATOR ONLY, LOCAL ONLY. Marks one SSO provider's domain as verified in
// the local copy of the auth database (the one `npm run dev` uses), so you
// can try "Sign in with your company" against a test identity provider
// (a free Okta or Auth0 developer tenant) with a made-up domain such as
// acme.test that has no DNS you control.
//
//   npm run auth:sso:verify-domain:local -- acme-okta
//
// There is deliberately no remote version. On the deployed server the DNS
// TXT record IS the proof that the company owns the domain: without it,
// anyone could register a provider for "bank.com" and sign in as its staff.
// Deployed companies verify on the /company-sso page.

import { readBindingId, runCf } from "./cf.ts";

const providerId = (process.argv[2] ?? "").trim();
// Strict, because the ID goes into the SQL text (cf d1 raw runs two
// statements in one --sql, with no parameters). Same rule as the
// /company-sso form.
if (!/^[a-z0-9-]{3,40}$/.test(providerId)) {
  console.error("Usage: npm run auth:sso:verify-domain:local -- <providerId>");
  process.exitCode = 1;
} else {
  // cf takes the database by its ID (from cloudflare.config.ts), not its name.
  const databaseId = readBindingId("AUTH_DB");
  const sql =
    `UPDATE ssoProvider SET domainVerified = 1 WHERE providerId = '${providerId}'; ` +
    `SELECT providerId, domain, organizationId, domainVerified FROM ssoProvider WHERE providerId = '${providerId}';`;
  const result = databaseId ? runCf(["d1", "raw", databaseId, "--local", "--sql", sql]) : undefined;
  if (!result) {
    console.error("AUTH_DB has no database ID yet in cloudflare.config.ts (create the D1 database first).");
    process.exitCode = 1;
  } else if (result.status !== 0) process.exitCode = result.status ?? 1;
  else console.log(`If a row is shown above with domainVerified 1, staff at that domain can sign in through ${providerId} on your local server.`);
}
