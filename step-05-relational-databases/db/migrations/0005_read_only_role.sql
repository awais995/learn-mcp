-- 0005: a read-only role for the Worker (least privilege).
--
-- Step 5's tools only read. So the deployed Worker doesn't connect as the
-- branch owner (who can drop tables), but as a login role that is a member
-- of stockroom_read, which may only SELECT from the tables the tools use.
-- If a bug or a prompt injection ever made the Worker run a write, Postgres
-- would refuse it.
--
-- stockroom_read has no password and can't log in: it only holds the rights.
-- You create the login role, stockroom_reader, with its own password, in the
-- Neon SQL Editor (NOTES.md shows how), so no password is ever in git.
--
-- Roles belong to the whole Postgres server, not one database, so create it
-- only if it doesn't exist yet.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_read') THEN
    CREATE ROLE stockroom_read NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public, staging TO stockroom_read;

-- Only the tables the tools read. Not schema_migrations, not the 1NF and 2NF
-- teaching tables. A table added later gets its own GRANT in its migration.
GRANT SELECT ON categories, customers, products, orders, order_items TO stockroom_read;
GRANT SELECT ON staging.flat_sales TO stockroom_read;
