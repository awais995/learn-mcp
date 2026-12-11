-- 0009: the tenant registry. One row per company that is NOT on the default
-- shared tier, saying where its business data lives (book lesson 19.7 and
-- TENANCY.md):
--
--   tier = 'shared'      shared tables in this database, kept apart by
--                        row-level security. database_binding is NULL.
--                        A company with no row here is shared too.
--   tier = 'enterprise'  its own Neon database (its own Neon project),
--                        reached through its own Hyperdrive binding, named
--                        in database_binding (for example
--                        HYPERDRIVE_ENTERPRISE). The Worker only accepts a
--                        name from its allowlist in src/tenant/databases.ts.
--
-- This table lives in the SHARED database, because the router must read it
-- before it knows any other database to use. The same numbered migrations
-- run on every tenant database, so a dedicated database gets an empty copy
-- of this table that nothing reads.
--
-- Only the owner writes it (scripts/set-tenant-tier.ts). The connector role
-- may read it, and, like every table with org_id, only its own company's
-- row: the router reads the row with the company set for the transaction.
CREATE TABLE public.tenants (
  org_id           text        PRIMARY KEY CHECK (org_id <> ''),
  tier             text        NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A shared company names no database; an enterprise company must name a
  -- binding shaped like a Hyperdrive binding name. The IS NOT NULL matters:
  -- NULL ~ '...' is NULL, and a CHECK that comes out NULL passes.
  CONSTRAINT tenants_binding_matches_tier CHECK (
    (tier = 'shared' AND database_binding IS NULL)
    OR (tier = 'enterprise' AND database_binding IS NOT NULL AND database_binding ~ '^HYPERDRIVE_[A-Z][A-Z0-9_]*$')
  )
);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON public.tenants TO stockroom_app;
-- TRUNCATE skips row-level security (see 0008).
REVOKE TRUNCATE ON public.tenants FROM PUBLIC, stockroom_app, stockroom_read, CURRENT_USER;
