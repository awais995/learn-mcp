-- 0006: the connector role, the database login the deployed Worker uses
-- (through Hyperdrive) from step 6 on.
--
-- Two roles, two jobs:
--   neondb_owner    the branch owner. Runs migrations and seeds from your
--                   machine (.env.dev, .env.step-06). Owns every table, can
--                   change the schema, and on Neon has BYPASSRLS, so
--                   row-level security never applies to it. The Worker must
--                   never connect as it.
--   stockroom_app   the connector role (this file). Reads and writes business
--                   rows, can't change the schema, and has NOBYPASSRLS, so the
--                   row-level security policies of step 6's prompt 6 apply to
--                   every query it runs.
--
-- Why here and not in the Neon console: a role made in the console or the
-- API joins neon_superuser and gets BYPASSRLS, which skips every policy. A
-- role made with CREATE ROLE gets only what we grant below.
--
-- No password here, so none is ever in git: `npm run neon:connector:dev` or
-- `neon:connector:step06` sets one and hands the connection string to
-- Hyperdrive (or to your local .env). Until then the role can't log in.
--
-- Roles belong to the whole branch (every database on it), not one database,
-- so create it only if it doesn't exist yet. If a stockroom_app already
-- exists (say someone made it by hand in the console), refuse to go on when
-- it could skip row-level security, rather than trust it. (We can't just
-- ALTER it: on Neon the owner isn't a real superuser, and Postgres lets only
-- a superuser change attributes such as SUPERUSER and REPLICATION.)
DO $$
DECLARE
  existing pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM pg_roles WHERE rolname = 'stockroom_app';
  IF NOT FOUND THEN
    -- New roles are NOSUPERUSER, NOCREATEDB, NOCREATEROLE and NOREPLICATION
    -- by default. NOBYPASSRLS is the default too; we say it because it is the
    -- point of this role.
    CREATE ROLE stockroom_app LOGIN NOBYPASSRLS;
  ELSIF existing.rolbypassrls OR existing.rolsuper OR existing.rolcreaterole OR existing.rolcreatedb THEN
    RAISE EXCEPTION 'stockroom_app already exists and can bypass row-level security or manage roles. Drop it and run the migration again.';
  ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    IF pg_has_role('stockroom_app', 'neon_superuser', 'MEMBER') THEN
      RAISE EXCEPTION 'stockroom_app already exists and is a member of neon_superuser (made in the console). Drop it and run the migration again.';
    END IF;
  END IF;
END
$$;

-- Use the tables, but create nothing in the schemas (PostgreSQL 15 and later
-- already deny CREATE on public to everyone but the owner; this says so).
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
REVOKE CREATE ON SCHEMA public, staging FROM stockroom_app;

-- Exactly what the tools need, table by table. Nothing on schema_migrations
-- or the 1NF and 2NF teaching tables. No TRUNCATE, which row-level security
-- doesn't cover, and no ALTER or DROP, which only the owner can do.
--   read:  the five sales tables and the old spreadsheet (compare_designs)
--   write: new orders and their lines (create_order, prompt 5). Products,
--          customers and categories are changed by the owner's scripts only.
GRANT SELECT ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
GRANT INSERT ON orders, order_items TO stockroom_app;
