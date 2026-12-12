// OPERATOR ONLY. Marks one user's email as verified in this step's auth
// database (D1), so they can accept an invitation (step 7, TENANCY.md).
//
//   npm run auth:verify-email:local  -- ana@example.com    (npm run dev's copy)
//   npm run auth:verify-email:remote -- ana@example.com    (the deployed D1)
//
// The server sends no email, so it has no way to verify an address itself.
// Run this only after you have confirmed, outside Stockroom, that the person
// really controls that mailbox (for example, they replied from it). Running
// it for an address you haven't checked lets whoever signed up with it
// accept any invitation sent to it. Users who sign in through their
// company's SSO are verified by their identity provider and don't need this.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const where = process.argv[2];
const email = (process.argv[3] ?? "").trim().toLowerCase();
// Strict, because the address goes into the SQL text (wrangler d1 execute
// --command takes no parameters): letters, digits and . _ % + - only.
if ((where !== "--local" && where !== "--remote") || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
  console.error("Usage: npm run auth:verify-email:<local|remote> -- <email>");
  process.exitCode = 1;
} else {
  const root = resolve(import.meta.dirname, "..");
  const wrangler = resolve(root, "node_modules/wrangler/bin/wrangler.js");
  const sql = `UPDATE user SET emailVerified = 1 WHERE email = '${email}'; SELECT email, emailVerified FROM user WHERE email = '${email}';`;
  // Node runs Wrangler directly, not through a shell (see set-connector-password.ts).
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", "learn-mcp-step-08-auth", where, "--command", sql], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  else console.log(`If a row is shown above with emailVerified 1, ${email} can now accept invitations sent to it.`);
}
