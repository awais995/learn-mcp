/// <reference types="vite/client" />
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { COMPARISON_NAMES, compareDesigns } from "../src/sales/compare";
import { createOrder, OrderInputError } from "../src/sales/create-order";
import { listOrders } from "../src/sales/orders";
import { answerQuestion, QUESTION_NAMES } from "../src/sales/questions";
import { describeSchema } from "../src/sales/schema";
import { GROUP_BY, salesSummary } from "../src/sales/summary";
import { safeErrorFields } from "../src/tools/errors";
import { withOwnerDb } from "./owner-db";
import { B_CUSTOMER_EMAIL, B_MARKER, B_PRODUCT, type Company, twoCompanies } from "./two-companies";

// The query check: the data matrix can't see a query that forgot its
// "org_id = $1", because row-level security still hides B's rows from the
// connector. So here every tool query runs as a role that SKIPS row-level
// security, on this run's own test database: the owner (on Neon it has
// BYPASSRLS). Now the SQL's own WHERE is the only thing keeping B out, and a
// query without it hands B's "Zeta" rows to A, which these tests catch.

let a: Company;
beforeAll(async () => {
  ({ a } = await twoCompanies());
});

it("runs as a role that really skips row-level security (or this check proves nothing)", async () => {
  const { rows } = await withOwnerDb((db) =>
    db.query<{ skips: boolean }>("SELECT rolbypassrls OR rolsuper AS skips FROM pg_roles WHERE rolname = current_user"),
  );
  expect(rows[0]?.skips).toBe(true);
});

describe("every tool query keeps its own company filter, with row-level security out of the way", () => {
  const asOwner = <T>(fn: (db: Db) => Promise<T>) => withOwnerDb(fn);

  it.each(QUESTION_NAMES)("answer_business_question %s", async (q) => {
    const answer = await asOwner((db) => answerQuestion(db, a.orgId, q, {}, 100));
    expect(JSON.stringify(answer)).not.toMatch(B_MARKER);
  });

  it.each(COMPARISON_NAMES)("compare_designs %s", async (q) => {
    const result = await asOwner((db) => compareDesigns(db, a.orgId, q));
    expect(JSON.stringify(result)).not.toMatch(B_MARKER);
  });

  it.each(GROUP_BY)("get_sales_summary by %s", async (g) => {
    const summary = await asOwner((db) => salesSummary(db, a.orgId, g, {}, 25));
    expect(JSON.stringify(summary)).not.toMatch(B_MARKER);
    expect(summary.totals.orders).toBe(139);
  });

  it("describe_schema counts", async () => {
    const tables = await asOwner((db) => describeSchema(db, a.orgId));
    expect(tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(139);
  });

  it("list_orders, every page", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await asOwner((db) => listOrders(db, { orgId: a.orgId, userId: a.userId }, {}, cursor, 50));
      seen.push(...page.orders.map((o) => o.order_no));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(139);
    expect(seen).not.toContain("ZETA-1");
  });

  it("create_order looks up customers and products in A only", async () => {
    // Inside a transaction that is always rolled back: nothing is written.
    const attempt = (customerEmail: string, product: string) =>
      withOwnerDb((db) =>
        db.query("BEGIN").then(
          () => createOrder(db, a.orgId, a.userId, { customerEmail, orderDate: "2026-12-01", items: [{ product, quantity: 1 }] }),
        ).finally(() => db.query("ROLLBACK")),
      );
    await expect(attempt(B_CUSTOMER_EMAIL, "Box File")).rejects.toBeInstanceOf(OrderInputError);
    await expect(attempt("accounts@greenleaf.example", B_PRODUCT)).rejects.toBeInstanceOf(OrderInputError);
  });
});

describe("the architecture rule: tools reach data only through forTenant", () => {
  // Read the tools' source at build time and look for any other way in.
  const sources = import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("finds the tools", () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(7);
  });

  it.each(Object.keys(sources))("%s uses forTenant, never withDb, withTransaction, withDatabase or pg", (file) => {
    const code = sources[file]!;
    expect(code).not.toMatch(/\bwith(Db|Transaction|Database)\b/);
    expect(code).not.toMatch(/from "pg"/);
  });
});

describe("logs and errors carry no rows", () => {
  it("logs a database error's code and table, never its message or detail", () => {
    const pgError = Object.assign(new Error("duplicate key value violates unique constraint \"customers_org_id_email_key\""), {
      code: "23505",
      table: "customers",
      constraint: "customers_org_id_email_key",
      detail: "Key (org_id, email)=(org_1, ana@example.com) already exists.",
    });
    const fields = safeErrorFields(pgError);
    expect(fields).toEqual({ name: "Error", code: "23505", table: "customers", constraint: "customers_org_id_email_key" });
    expect(JSON.stringify(fields)).not.toContain("ana@example.com");
  });
});
