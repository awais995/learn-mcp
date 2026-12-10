-- 0008: row-level security on every table that holds a company's rows
-- (book lessons 19.8 and 19.9).
--
-- Until now, every query had to remember "WHERE org_id = $1". From here on
-- Postgres enforces it as well: each table gets one policy that lets a
-- query see and write only the rows of the company set for the current
-- transaction, in app.tenant_id. The server sets it in exactly one place,
-- forTenant() in src/db/client.ts, from the verified token:
--
--   SELECT set_config('app.tenant_id', $1, true)   -- true: this transaction only
--
-- How the policy reads:
--   USING       which existing rows a query may see, update or delete.
--   WITH CHECK  which rows a query may insert, or turn a row into.
--   current_setting('app.tenant_id', true)
--               the company set for this transaction. The "true" means
--               "missing is NULL, not an error", and org_id = NULL is never
--               true, so a query run with no company set sees nothing and
--               can write nothing. It fails closed.
--   TO PUBLIC   for every role, not only the connector role. FORCE makes the
--               table's owner subject to it too (normally an owner skips its
--               own table's policies), so the owner's seed and demo scripts
--               set the company the same way (scripts/tenant.ts). On Neon
--               the owner also has BYPASSRLS, which skips policies whatever
--               FORCE says; that's one more reason the Worker never connects
--               as the owner.
--
-- The 1NF and 2NF teaching tables get it too: they hold company rows, and
-- "every table with an org_id" is a rule a test can check
-- (test/data-matrix.test.ts fails if a table with org_id lacks forced RLS).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_lines_1nf',
    'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;

-- TRUNCATE empties a table without looking at rows, so row-level security
-- never sees it: one TRUNCATE would wipe every company. No role may do it,
-- the owner included (an owner can revoke its own privileges; it could grant
-- them back, but no script of ours does). Future tables too.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, stockroom_app, stockroom_read, CURRENT_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE TRUNCATE ON TABLES FROM CURRENT_USER;

-- A function marked SECURITY DEFINER runs as its owner, and so would skip
-- these policies on Neon. We have none, and new functions must not be
-- callable by everyone by default: only a GRANT we write and review can let
-- the connector call one. (Views and materialized views are checked by
-- test/data-matrix.test.ts: the connector may read no view unless it is
-- security_invoker, and no materialized view, because a materialized view
-- stores rows with no policy on them.)
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
