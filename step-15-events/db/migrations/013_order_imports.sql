-- 013: bulk order imports through a queue (step 12, Cloudflare Queues).
--
-- bulk_import_orders records one row in `imports`, splits the CSV into
-- messages of at most 50 rows and puts them on the order-imports queue. The
-- Worker's queue consumer writes the orders later, in the background, and
-- records what happened to every CSV row in `import_rows`. get_import_status
-- reads both tables back for the model.
--
-- Queues deliver AT LEAST once: a message can arrive twice (a retry after a
-- timeout, say). Two keys make a repeat change nothing:
-- - import_rows' primary key (org_id, import_id, row_number): each CSV row
--   has one outcome, written with ON CONFLICT DO NOTHING, so the counts never
--   double;
-- - orders.import_id + orders.source_order_number, unique together: one
--   order per order number in the file, however often its message arrives.
--   A retry finds the order already there and records it instead of making a
--   second one (src/imports.ts).
--
-- Like every business table: org_id first and in every key, row-level
-- security enabled and forced with the same company check, and the connector
-- may read and write rows but never DELETE or TRUNCATE them. An import is
-- history: it is kept, not removed.

CREATE TABLE imports (
  org_id        text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 100),
  import_id     uuid NOT NULL,
  -- The person who started it (the user id from the verified token). The
  -- consumer re-checks that this person is still an admin of the company
  -- before it writes each batch, and get_import_status shows a person only
  -- their own imports.
  started_by    text NOT NULL CHECK (length(started_by) BETWEEN 1 AND 200),
  -- The request that started it, so its logs can be found.
  request_id    text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  total_rows    integer NOT NULL CHECK (total_rows BETWEEN 1 AND 2000),
  total_orders  integer NOT NULL CHECK (total_orders BETWEEN 1 AND 2000),
  message_count integer NOT NULL CHECK (message_count BETWEEN 1 AND 100),
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Set once, when the consumer stops the import (the person who started it
  -- was removed from the company, or is no longer an admin). The rows not yet
  -- written are recorded as failed with this reason.
  refused_at     timestamptz,
  refused_reason text CHECK (length(refused_reason) <= 500),
  PRIMARY KEY (org_id, import_id)
);

CREATE INDEX imports_org_user_created_idx ON imports (org_id, started_by, created_at DESC);

CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  -- The row's number in the CSV file: the header is row 1, the first data row is 2.
  row_number integer NOT NULL CHECK (row_number >= 2),
  outcome    text    NOT NULL CHECK (outcome IN ('imported', 'failed')),
  -- The order it became (imported rows only).
  order_ref  text    CHECK (order_ref ~ '^SR-[0-9]+$'),
  -- Why it failed, in words the user can act on (failed rows only).
  reason     text    CHECK (length(reason) <= 300),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  CHECK ((outcome = 'imported' AND order_ref IS NOT NULL AND reason IS NULL)
      OR (outcome = 'failed' AND order_ref IS NULL AND reason IS NOT NULL))
);

-- Which import an order came from, and its order number in that file.
-- NULL for orders made by create_order and submit_draft.
ALTER TABLE orders ADD COLUMN import_id uuid;
ALTER TABLE orders ADD COLUMN source_order_number text CHECK (length(source_order_number) BETWEEN 1 AND 50);
ALTER TABLE orders ADD CONSTRAINT orders_import_pair CHECK ((import_id IS NULL) = (source_order_number IS NULL));

-- The idempotency key: one order per order number per import, per company.
CREATE UNIQUE INDEX orders_org_import_source_key ON orders (org_id, import_id, source_order_number) WHERE import_id IS NOT NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows'] LOOP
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

-- Read and write rows only. No DELETE: an import's record is kept.
GRANT SELECT, INSERT, UPDATE ON imports, import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, CURRENT_USER;

COMMENT ON TABLE imports IS 'One bulk order import (step 12): who started it, how many rows, and whether it was stopped.';
COMMENT ON TABLE import_rows IS 'The outcome of each CSV row of an import, written once (the key makes a redelivered queue message change nothing).';
COMMENT ON COLUMN orders.source_order_number IS 'The order number in the imported CSV (step 12). With import_id, unique per company: a redelivered message finds this order instead of making another.';
