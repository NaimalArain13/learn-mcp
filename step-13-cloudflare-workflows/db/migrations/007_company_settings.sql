-- 007: each company's own settings (book lesson 19.11).
--
-- One row per company, holding the values that make the server behave
-- differently for each company without different code: the currency its
-- amounts are in, the month its fiscal year starts, and the monthly revenue
-- it counts as a good month. A company with no row uses the defaults below.
--
-- Like every business table: org_id first, row-level security enabled and
-- forced with the same company check, and the connector may read and write
-- rows but never TRUNCATE. The Worker caches a company's row in Workers KV
-- under org:<orgId>:settings (src/settings.ts) and clears it on every update.

CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 100),
  currency                text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Read and write rows only. No DELETE: a company's settings go back to the
-- defaults by update, and rows only disappear when the company is closed,
-- which the owner does.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;
