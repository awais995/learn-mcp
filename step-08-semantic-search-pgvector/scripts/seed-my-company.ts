// Copies the demo sales into YOUR company, so the account you sign in with
// sees data in Claude and ChatGPT.
//
//   npm run neon:seed:dev -- <your company ID>      (dev branch, .env.dev)
//   npm run neon:seed:step08 -- <your company ID>   (step-08 branch, .env.step-08)
//
// Your company ID is the organization ID in this step's auth database (D1).
// NOTES.md shows the query that finds it from your email.
//
// From step 7 it follows the company's tier, like the Worker's router: it
// reads the company's row in the shared database's tenants table, and seeds
// an enterprise company into its own database (MIGRATION_DATABASE_URL_<BINDING>).
// That database needs the demo company too: migration 0001 loads it into
// every database the migrations run on.

import { Client } from "pg";
import { companyDatabase } from "./company-database.ts";
import { copyDemoCompany } from "./copy-demo.ts";

const orgId = process.argv[2];
if (!orgId || !process.env.MIGRATION_DATABASE_URL) {
  console.error("Usage: npm run neon:seed:dev -- <your company ID>   (MIGRATION_DATABASE_URL comes from the .env file)");
  process.exit(1);
}

// Where this company's data lives (scripts/company-database.ts).
const { url, binding } = await companyDatabase(orgId);
console.log(`Company ${orgId} is ${binding ? `enterprise, on ${binding}` : "shared"}.`);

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
