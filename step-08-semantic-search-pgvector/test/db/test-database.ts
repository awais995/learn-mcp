// Runs in Node.js (from vitest.config.ts), before and after the tests: gives
// each test run its own empty Postgres database, migrated from zero, so the
// tests run real SQL against a real database (no mocks) and can never touch
// your dev or step-07 data.
//
// Two ways, chosen by what .env.test holds (see .env.example):
//   NEON_API_KEY + NEON_PROJECT_ID: a Neon branch made for this run, from your
//     dev branch (NEON_TEST_PARENT_BRANCH, step-07-dev for this step), deleted when the run ends (and set to expire in an hour, in
//     case a crashed run never gets to delete it).
//   TEST_DATABASE_URL: a Postgres server you run yourself. The run creates a
//     database on it and drops it at the end.

import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Client } from "pg";
import { migrate } from "../../scripts/migrate.ts";

const NEON_API = "https://console.neon.tech/api/v2";
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../db/migrations");

// url: the owner (migrations, seeding, checks). connectorUrl: the connector
// role stockroom_app (migration 0006), which the Worker under test uses
// through its HYPERDRIVE binding, exactly as the deployed Worker does.
// enterprise: a second database, migrated the same way, standing in for an
// enterprise company's own Neon database (the HYPERDRIVE_ENTERPRISE binding).
export type DatabaseUrls = { url: string; connectorUrl: string };
export type TestDatabase = DatabaseUrls & { enterprise: DatabaseUrls; cleanup: () => Promise<void> };

export async function createTestDatabase(): Promise<TestDatabase> {
  const runId = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}_${process.pid}`;
  const local = process.env.TEST_DATABASE_URL;
  if (local) return freshDatabase(local, runId, async () => {});

  const apiKey = process.env.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID;
  if (!apiKey || !projectId) {
    throw new Error(
      "The tests need a Postgres database of their own. Put NEON_API_KEY and NEON_PROJECT_ID " +
        "(or TEST_DATABASE_URL) in .env.test, as shown in .env.example.",
    );
  }
  const neon = neonApi(apiKey, projectId);
  const branch = await neon.createBranch(`test-run-${runId}`, process.env.NEON_TEST_PARENT_BRANCH ?? "dev");
  const deleteBranch = () => neon.deleteBranch(branch.id);
  try {
    // Neon's string says sslmode=require; pg treats that as verify-full
    // anyway, so say so and skip pg's warning about it.
    const uri = new URL(await neon.connectionUri(branch.id));
    uri.searchParams.delete("channel_binding");
    uri.searchParams.set("sslmode", "verify-full");
    const adminUrl = uri.toString();
    // A new branch's compute can take a while to start the first time.
    await waitUntilReachable(adminUrl);
    return await freshDatabase(adminUrl, runId, deleteBranch);
  } catch (error) {
    await deleteBranch().catch(() => {});
    throw error;
  }
}

// Creates two empty databases next to the one adminUrl points at (shared and
// enterprise), applies every migration to each, and returns their URLs.
// Both use the same stockroom_app role (a role belongs to the whole server,
// or the whole Neon branch), so its password is set once, after both exist.
async function freshDatabase(adminUrl: string, runId: string, afterDrop: () => Promise<void>): Promise<TestDatabase> {
  const names = [`stockroom_test_${runId}`, `stockroom_test_${runId}_ent`];
  const urls = names.map((name) => {
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    return url.toString();
  });
  const cleanup = async () => {
    for (const name of names) {
      await withClient(adminUrl, (c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    }
    await afterDrop();
  };
  let password: string;
  try {
    for (const [i, name] of names.entries()) {
      await withClient(adminUrl, (c) => c.query(`CREATE DATABASE "${name}"`));
      await migrate(urls[i]!, MIGRATIONS_DIR, () => {});
    }
    password = await setConnectorPassword(urls[0]!);
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
  const [shared, enterprise] = urls.map((url) => ({ url, connectorUrl: asConnector(url, password) }));
  return { ...shared!, enterprise: enterprise!, cleanup };
}

// Tries to connect for up to about a minute and a half, so a cold Neon
// compute doesn't fail the whole run with "timeout expired".
async function waitUntilReachable(url: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await withClient(url, (c) => c.query("SELECT 1"));
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      console.log(`Test database not reachable yet (${(error as Error).message}), trying again...`);
    }
  }
}

// Migration 0006 creates stockroom_app with no password. Give it a random one
// for this run (on a Neon test branch that changes only the test branch).
async function setConnectorPassword(ownerUrl: string): Promise<string> {
  const password = randomBytes(24).toString("base64url");
  await withClient(ownerUrl, async (c) => {
    const { rows } = await c.query<{ sql: string }>("SELECT format('ALTER ROLE stockroom_app WITH PASSWORD %L', $1::text) AS sql", [password]);
    await c.query(rows[0]!.sql);
  });
  return password;
}

function asConnector(ownerUrl: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = "stockroom_app";
  url.password = password;
  return url.toString();
}

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 30_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

function neonApi(apiKey: string, projectId: string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${NEON_API}/projects/${projectId}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Neon API ${method} ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  async function waitForOperations(ids: string[]): Promise<void> {
    for (const id of ids) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const { operation } = await call<{ operation: { status: string } }>("GET", `/operations/${id}`);
        if (operation.status === "finished") break;
        if (operation.status === "failed" || operation.status === "error") throw new Error(`Neon operation ${id} failed`);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }

  return {
    async createBranch(name: string, parentName: string): Promise<{ id: string }> {
      const { branches } = await call<{ branches: { id: string; name: string }[] }>("GET", "/branches");
      const parent = branches.find((b) => b.name === parentName);
      if (!parent) {
        const names = branches.map((b) => `"${b.name}"`).join(", ") || "none";
        throw new Error(
          `No Neon branch named "${parentName}" in project ${projectId} to make the test branch from. ` +
            `Its branches are: ${names}. Set NEON_TEST_PARENT_BRANCH in .env.test to the one to use.`,
        );
      }
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d+Z$/, "Z");
      const created = await call<{ branch: { id: string }; operations: { id: string }[] }>("POST", "/branches", {
        branch: { name, parent_id: parent.id, expires_at: expiresAt },
        endpoints: [{ type: "read_write" }],
      });
      await waitForOperations(created.operations.map((o) => o.id));
      return created.branch;
    },
    async connectionUri(branchId: string): Promise<string> {
      const params = new URLSearchParams({
        branch_id: branchId,
        database_name: process.env.NEON_DATABASE_NAME ?? "neondb",
        role_name: process.env.NEON_ROLE_NAME ?? "neondb_owner",
      });
      const { uri } = await call<{ uri: string }>("GET", `/connection_uri?${params}`);
      return uri;
    },
    async deleteBranch(branchId: string): Promise<void> {
      await call("DELETE", `/branches/${branchId}`);
    },
  };
}
