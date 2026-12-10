# Step 06: Neon in production

Live MCP URL: https://learn-mcp-step-06.awais-mcp.workers.dev/mcp

## Branches and roles

| Neon branch | Used for | Owner string in |
| --- | --- | --- |
| `step-06` (from `step-05`) | production: the deployed Worker, through Hyperdrive | `.env.step-06` |
| `step-06-dev` (from `step-06`) | development: `npm run dev`, trying migrations first | `.env.dev` |
| `test-run-…` (from `step-06-dev`) | one per `npm test` run, deleted afterwards | made by the tests |

Two roles, two jobs:

- **`neondb_owner`** runs migrations and seeds from your machine. It owns the tables and can change the schema. On Neon it has `BYPASSRLS` (checked on step-06-dev: `rolbypassrls` is `t`), so row-level security never applies to it. The Worker never connects as it.
- **`stockroom_app`**, the connector role, is what the Worker uses. Migration `0006` creates it with `NOBYPASSRLS`. It can read the sales tables and insert orders and their lines, and from migration 0008 only ever the rows of the company set for its transaction. It can't update, delete, truncate, or create, alter or drop anything. It is made in SQL, not in the Neon console, because a console role joins `neon_superuser` and gets `BYPASSRLS`. `test/connector-role.test.ts` fails if the role ever has `BYPASSRLS`, belongs to another role, or can change the schema.

`npm run neon:connector:dev` and `npm run neon:connector:step06` set the connector's password. No password is ever in git.

## What pooling changes

In step 5, every tool call opened a new connection from the Worker straight to Neon. That meant a TCP connection, a TLS handshake and a Postgres login, all crossing the internet before the first query ran. It was slow, and a burst of calls meant a burst of connections on Neon.

With Hyperdrive, the Worker's `pg` Client still opens a connection per request, because a Worker keeps nothing between requests. But that connection only goes to Hyperdrive inside Cloudflare's network. Hyperdrive keeps a small pool of connections to Neon already open and logged in, near Neon's region. It lends one to each query and takes it back afterwards. Neon sees a few long-lived connections instead of one per tool call.

The catch is that a pooled connection is shared. The next request on the same Neon connection may be for another company. Anything left on the connection (a session setting such as `SET app.tenant_id`) would still be there for that request. That's why prompt 6 sets the company with `set_config('app.tenant_id', $1, true)` inside a transaction. The `true` means "for this transaction only", so it is gone before the connection goes back to the pool (book lesson 19.9).

Hyperdrive gets Neon's direct endpoint, not the `-pooler` one. Hyperdrive is the pool, so putting Neon's PgBouncer behind it would only add a second pool in transaction mode.

## Why query caching is off

Hyperdrive can cache the results of read queries. The cache key is the SQL text and its parameters, not what is set on the connection. With row-level security, the company isn't in the query: it is in the `app.tenant_id` setting, and the policy adds the filter inside Postgres. Two companies that run the same query then send Hyperdrive identical text with identical parameters. If company A's result were cached, company B would be handed A's rows, and Postgres would never see B's query to filter it.

So the Hyperdrive config is created with `--caching-disabled` (in `scripts/set-connector-password.ts`), and every query goes to Postgres, where the policy applies.

## Row-level security: what guards what

Migration `0008` turns on **and forces** row-level security on all 10 tables that have an `org_id`, with one policy for every role:

```sql
USING      (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

Every tool reaches the database only through `forTenant(caller, fn)` in `src/db/client.ts`. It opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token, runs the tool's queries, and commits. If no company is set, `current_setting` returns NULL and a query sees and writes nothing, so it fails closed. The owner's scripts (`copy-demo.ts`, `seed-my-company.ts`, `sql-demo.ts`) set the company the same way, through `scripts/tenant.ts`. Copying the demo company reads it as `org_demo` and then writes as your company, in one transaction.

Gaps from lesson 19.10 that the policies don't cover, and how each is closed:

- **"Not found" leaks existence.** `create_order` gives word-for-word the same error for another company's customer or product as for one that doesn't exist. The data matrix compares the two texts.
- **TRUNCATE skips row-level security.** It is revoked from `stockroom_app`, `stockroom_read` and the owner, including on future tables, and a test checks every table.
- **SECURITY DEFINER functions, non-`security_invoker` views and materialized views** can return rows without the policy. We have none. New functions aren't executable by everyone by default, and a test fails if the connector can reach any of the three.
- **Rows in logs and errors.** Database errors are logged with only the SQLSTATE code, table and constraint, never the message or detail, which can hold row values. The model gets a fixed sentence.

### The three planted bugs

Each bug was planted on its own and the full suite was run (187 tests), then the bug was removed.

| Planted bug | What it looks like | Caught by | Tests that failed |
| --- | --- | --- | --- |
| 1. `WITH CHECK (true)` on `orders` | `ALTER POLICY tenant_isolation ON public.orders WITH CHECK (true);` added to 0008 | **Data matrix**: A writes an order as B, and an order is written with no company set. The policy catalog check also caught it. | 3 |
| 2. A query outside `forTenant` | `list_orders` used `withDb` instead of `forTenant` | **Data matrix**: A sees 0 of its own 139 orders, because with no company set a query sees nothing. The architecture check (tools may only use `forTenant`) and 5 list_orders tests also caught it. | 8 |
| 3. No `org_id` in a tool's WHERE | `list_orders` used `WHERE $1::text IS NOT NULL` instead of `WHERE o.org_id = $1` | **Only the query check.** The data matrix **passed**: the connector still saw only A's rows, because row-level security hid B's. The query check runs the same query as the owner, who skips row-level security, and B's `ZETA-1` order appeared. | 1 |

Why a policy with **no** WITH CHECK at all is not a bug: PostgreSQL then checks new rows with the USING expression. `WITH CHECK (true)` is the bug, because it explicitly lets any row in.

Why bug 3 matters even though the matrix can't see it: with row-level security, the company filter in the SQL is a second guard. If the policy is ever dropped, or a query runs as the owner (who has BYPASSRLS on Neon), that filter is the only guard left. The data matrix tests the policy; the query check tests the SQL. Each catches what the other can't.

To plant them yourself (for the defence video), make one of the three edits above, run `npm test`, see which tests fail, then undo the edit.

## Practice questions

Practice: 1A, 2C, 3A, 4D, 5B, 6A, 7D, 8C, 9C, 10B, 11A, 12D, 13D, 14B, 15C.

## Reflection

1. What I learned

The most surprising thing I learned was how important `WITH CHECK` is in Row-Level Security. I understood that a policy with `WITH CHECK (true)` can allow users to insert data without proper company restrictions. Without the correct checks, one company could potentially insert data belonging to another company.

I also learned that security policies must control both which rows users can read and which data they can insert or update.

2. What was hard, and how I got past it

One challenge was that the tests timed out and Neon started dropping database connections. I understood that running too many tests together was creating connection pressure.

I worked through this by running the tests two files at a time instead of running everything together. This helped me understand why database connections need to be managed carefully.

3. What I'll learn next on my own

I want to understand Hyperdrive and database connection pooling more deeply. I'll read the Cloudflare Hyperdrive documentation and learn how it manages connections between a Worker and Neon.

One question I want to explore is: How does Hyperdrive reuse database connections and handle multiple requests when many users access the application at the same time?