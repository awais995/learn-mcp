import { env } from "cloudflare:workers";
import type { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { DatabaseUnavailableError, withDb } from "../src/db/client";

// These run real SQL against this run's own Postgres database (see
// test/db/test-database.ts), from inside the Workers runtime, exactly as the
// deployed Worker connects. No mocks: a mock can't catch a wrong SQL statement.
describe("withDb", () => {
  it("connects and runs a parameterized query", async () => {
    const result = await withDb((db) => db.query<{ answer: number }>("SELECT $1::int + 1 AS answer", [41]));
    expect(result.rows[0]?.answer).toBe(42);
  });

  it("finds the migration record the runner created", async () => {
    const { rows } = await withDb((db) =>
      db.query<{ column_name: string }>(
        `SELECT a.attname AS column_name
           FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
          WHERE i.indrelid = 'public.schema_migrations'::regclass AND i.indisprimary`,
      ),
    );
    // name is schema_migrations' primary key: each file is recorded once.
    expect(rows.map((r) => r.column_name)).toEqual(["name"]);
  });

  it("logs a dropped connection instead of crashing the request", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await withDb(async (db) => {
      // pg reports a connection that drops while idle by emitting "error" on
      // the Client. We emit that event ourselves, because killing a real
      // connection on Neon is timing-dependent and made this test flaky.
      // Without withDb's listener, emit("error") throws, the way an unhandled
      // error would crash the request.
      expect(() => (db as unknown as EventEmitter).emit("error", new Error("Connection terminated unexpectedly"))).not.toThrow();
    });
    expect(errors.mock.calls.some(([line]) => String(line).includes("db_client_error"))).toBe(true);
    errors.mockRestore();
  });

  it("turns an unreachable database into a clear, recoverable error", async () => {
    const saved = env.DATABASE_URL;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // Port 1 on localhost: nothing listens there, so the connection is refused.
    (env as { DATABASE_URL: string }).DATABASE_URL = "postgresql://nobody:nothing@127.0.0.1:1/none";
    try {
      await expect(withDb((db) => db.query("SELECT 1"))).rejects.toBeInstanceOf(DatabaseUnavailableError);
    } finally {
      (env as { DATABASE_URL: string }).DATABASE_URL = saved;
      errors.mockRestore();
    }
  });
});
