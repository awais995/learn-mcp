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

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const providerId = (process.argv[2] ?? "").trim();
// Strict, because the ID goes into the SQL text (wrangler d1 execute
// --command takes no parameters). Same rule as the /company-sso form.
if (!/^[a-z0-9-]{3,40}$/.test(providerId)) {
  console.error("Usage: npm run auth:sso:verify-domain:local -- <providerId>");
  process.exitCode = 1;
} else {
  const root = resolve(import.meta.dirname, "..");
  const wrangler = resolve(root, "node_modules/wrangler/bin/wrangler.js");
  const sql =
    `UPDATE ssoProvider SET domainVerified = 1 WHERE providerId = '${providerId}'; ` +
    `SELECT providerId, domain, organizationId, domainVerified FROM ssoProvider WHERE providerId = '${providerId}';`;
  // Node runs Wrangler directly, not through a shell (see set-connector-password.ts).
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", "learn-mcp-step-07-auth", "--local", "--command", sql], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  else console.log(`If a row is shown above with domainVerified 1, staff at that domain can sign in through ${providerId} on your local server.`);
}
