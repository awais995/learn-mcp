// Copies the demo sales into YOUR company, so the account you sign in with
// sees data in Claude and ChatGPT.
//
//   npm run neon:seed:dev -- <your company ID>      (dev branch, .env.dev)
//   npm run neon:seed:step06 -- <your company ID>   (step-06 branch, .env.step-06)
//
// Your company ID is the organization ID in this step's auth database (D1).
// NOTES.md shows the query that finds it from your email.

import { Client } from "pg";
import { copyDemoCompany } from "./copy-demo.ts";

const orgId = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!orgId || !url) {
  console.error("Usage: npm run neon:seed:dev -- <your company ID>   (MIGRATION_DATABASE_URL comes from the .env file)");
  process.exit(1);
}

const client = new Client({ connectionString: url });
client.on("error", (error) => console.error(`connection error: ${error.message}`));
await client.connect();
try {
  const added = await copyDemoCompany(client, orgId);
  console.log(`Copied the demo sales into company ${orgId}:`);
  console.table(added);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
