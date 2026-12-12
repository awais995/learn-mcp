import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// How cf builds the Worker (`npm run dev`, `npm run deploy`): Cloudflare's
// Vite plugin, which reads cloudflare.config.ts for the Worker's settings.
export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// One copy of Zod in the bundle. Better Auth imports "zod/v4" while the
		// MCP SDK imports "zod"; bundled separately they become two Zod
		// instances, and schemas from one break inside the other at startup
		// ("ZodLazy is not a constructor"). Zod 4's "zod" and "zod/v4" are the
		// same API, so send both to the one package. (In wrangler.jsonc this was
		// "alias"; vitest.config.ts repeats it for the tests.)
		alias: { "zod/v4": "zod" },
	},
});
