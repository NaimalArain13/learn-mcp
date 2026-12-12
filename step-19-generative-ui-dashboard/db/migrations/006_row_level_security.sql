-- 006: row-level security on every business table (book lessons 19.8, 19.9).
--
-- The tools already filter every query by org_id. Row-level security is the
-- second lock on the same door: Postgres itself hides other companies' rows,
-- so one missing WHERE clause can't leak them.
--
-- For each table:
-- - ENABLE turns the policies on;
-- - FORCE applies them to the table's owner too, so no role we connect as
--   skips them by accident (only a role with BYPASSRLS, which ours lack);
-- - one policy for ALL commands and all roles (PUBLIC, not only the connector,
--   so the owner's scripts are held to it too):
--     USING      which existing rows a query may see, update or delete;
--     WITH CHECK which rows an INSERT or UPDATE may write.
--   Both compare org_id with the company set for this transaction:
--     SELECT set_config('app.tenant_id', '<org id>', true)
--   (src/db.ts forTenant does this for every tool call).
--
-- Failing closed: current_setting('app.tenant_id', true) is NULL when no
-- company was ever set, and '' after a transaction that set one has ended on
-- the same connection. NULLIF turns '' into NULL too, and org_id = NULL is
-- never true, so a query with no company set sees no rows and writes none.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
         USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t);
  END LOOP;
END
$$;
