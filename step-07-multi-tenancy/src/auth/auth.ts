import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions } from "./config";

function createAuth() {
  return betterAuth(authOptions(env));
}

let instance: ReturnType<typeof createAuth> | undefined;

// One Better Auth instance per Worker isolate, created on the first request
// rather than at startup: creating it starts database work (seeding the /mcp
// resource row), and Workers forbid I/O outside a request. It holds no request
// data: every user, session, client and key lives in D1.
export function getAuth(): ReturnType<typeof createAuth> {
  instance ??= createAuth();
  return instance;
}
