-- 0010: each company's own settings (book lesson 19.11), one row per
-- company, in the company's own tenant database: the shared one or, for an
-- enterprise company, its dedicated one (the router decides, as for orders).
--
--   currency                 ISO 4217 code the company reports in, e.g. PKR.
--                            A label for answers; amounts are not converted.
--   fiscal_year_start_month  1 to 12: the month the company's year starts.
--   sales_threshold          an order total at or above which the company
--                            counts a sale as large.
--
-- A company with no row uses the defaults in src/settings/store.ts, and the
-- tools say so ("not set yet") rather than present them as the company's.
-- Same row-level security as every table with org_id. The connector may
-- read, insert and update its own company's row (update_company_settings,
-- admins only, checked in code), never delete one.
CREATE TABLE public.company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  currency                char(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(14,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  updated_by              text          NOT NULL CHECK (updated_by <> '')
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_app, stockroom_read, CURRENT_USER;
