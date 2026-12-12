import { bindings, defineConfig } from "cf/config";
// The Worker itself. Importing it (rather than naming the file) lets
// `cf workers types` type its exports for the tests (`exports.default`).
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's configuration for the Cloudflare CLI (cf): `npm run dev`,
// `npm run deploy`, `npm run typecheck` (cf workers types) and the tests all
// read this file. It replaced wrangler.jsonc when step 8 moved to cf.
export default defineConfig({
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while graded.
		name: "learn-mcp-step-08",
		// Today's date in UTC when this step was created. No nodejs_compat flag:
		// Node.js compatibility is on by default from 2026-08-04.
		compatibilityDate: "2026-12-12",
		entrypoint,
		observability: {
			enabled: true,
		},
		env: {
			// The Worker's public URL: Better Auth's base URL, the OAuth issuer's
			// origin and the MCP resource (<url>/mcp). Not a secret. .dev.vars
			// overrides it with http://localhost:8787 for `npm run dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-08.awais-mcp.workers.dev"),
			// Origins of company identity providers approved for SSO, comma-separated,
			// such as "https://dev-123456.okta.com". Empty: no company uses SSO yet.
			SSO_IDP_ORIGINS: bindings.text(""),
			// Signs sessions and the OAuth query, and encrypts the JWT signing keys
			// in D1. Its value never goes in this file: .dev.vars locally, and
			// `npx cf workers secrets update BETTER_AUTH_SECRET` (run in your own
			// terminal) for the deployed Worker.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Auth data only (users, sessions, OAuth clients, companies): the D1
			// database learn-mcp-step-08-auth. Business data never goes here.
			// Local dev and tests use a local copy. Its migrations live in
			// ./migrations; `npm run db:migrate:local` and `db:migrate:remote`
			// apply them (cf takes the database ID and --dir, not the name).
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "ae864c41-7e25-45b0-9f87-a52ff7c575e9",
			}),
			// Business data: Neon, reached only through Hyperdrive. The deployed
			// Worker connects as the connector role stockroom_app (migration 0006),
			// never as the owner. Hyperdrive keeps a pool of open connections to the
			// step-08 branch near Neon, and its query cache is OFF.
			// `npm run neon:connector:step08` creates the config and fills in this
			// id. `npm run dev` doesn't use the config: it connects to the
			// step-08-dev branch through the string in
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, which
			// `npm run neon:connector:dev` writes to your git-ignored .env file.
			HYPERDRIVE: bindings.hyperdrive({
				id: "648cfaa8879e45fea7460adf99dca79d",
			}),
			// The enterprise tier (TENANCY.md): one company's own Neon database, in
			// its own Neon project (stockroom-enterprise, branch step-08), reached
			// as stockroom_app through its own Hyperdrive config, caching off. The
			// router (src/tenant/router.ts) uses it only for a company whose row in
			// the tenants table names this binding, and only because the binding is
			// on the allowlist in src/tenant/databases.ts.
			// `npm run neon:connector:enterprise:step08` creates the config and
			// fills in this id; `npm run neon:connector:enterprise:dev` writes the
			// local string for `npm run dev` to .env.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "434f18d364b74d22b81fd8c3994cd1e6",
			}),
			// A cache, not a store: each company's settings (src/settings/store.ts),
			// under keys that start with the company, built only by tenantKey()
			// ("org:<orgId>:settings"). Neon stays the source of truth; an entry
			// lives at most 5 minutes and is deleted when an admin changes the
			// settings. Its own namespace (learn-mcp-step-08-cache) for this step.
			// Workers AI, for embeddings: the model @cf/baai/bge-m3 turns a text
			// into 1,024 numbers (src/embeddings/embed.ts). It runs on Cloudflare,
			// so `npm run dev` reaches it over the network with your cf login;
			// the tests never do (remoteBindings: false in vitest.config.ts).
			AI: bindings.ai(),
			// Which embedder embed() uses: "workers-ai" (bge-m3, the real one) or
			// "test" (a word list in src/embeddings/model.ts, no network). The
			// tests set "test". Passages and questions must use the same one.
			EMBEDDINGS: bindings.text("workers-ai"),
			CACHE: bindings.kv({
				id: "d663f1eced354e44b1ac8e465a962514",
			}),
		},
	},
});
