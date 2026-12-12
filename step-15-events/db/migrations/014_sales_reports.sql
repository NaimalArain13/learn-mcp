-- 014: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- start_sales_report records one row here, then starts a SalesReport
-- Workflow instance whose id IS report_id. The Workflow (src/report-workflow.ts)
-- reads the year's orders in pages, computes the totals, saves them in
-- `report`, then waits for an admin's approval before it publishes.
--
-- This row is what the tools read and check ownership against, not the
-- Workflow's own saved state: get_report_status and approve_report first
-- find the row (row-level security limits that to the caller's company),
-- and only then look up the Workflow instance with the same id. So a guessed
-- report id from another company finds nothing here, and its instance is
-- never touched.
--
-- Every write the Workflow makes is safe to repeat, because a step can run
-- twice (a retry after a timeout, say): each UPDATE sets fixed values and is
-- guarded by the state it expects (WHERE state = 'building', say), so a
-- second run of the same step changes nothing.
--
-- Like every business table: org_id first and in every key, row-level
-- security enabled and forced with the same company check, and the connector
-- may read and write rows but never DELETE or TRUNCATE them. A report is a
-- record of what was approved and published: it is kept.

CREATE TABLE sales_reports (
  org_id        text    NOT NULL CHECK (length(org_id) BETWEEN 1 AND 100),
  -- Also the Workflow instance id.
  report_id     uuid    NOT NULL,
  -- The person who started it (the user id from the verified token). Before
  -- publishing, the Workflow re-checks that this person is still a member.
  started_by    text    NOT NULL CHECK (length(started_by) BETWEEN 1 AND 200),
  -- The request that started it, so its logs can be found.
  request_id    text    NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  year          integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- building -> waiting_for_approval -> published
  -- or refused (someone lost the right), expired (no approval in time),
  -- failed (the run couldn't be started at all). A run that fails later is
  -- read from the Workflow's own status by get_report_status.
  state         text    NOT NULL DEFAULT 'building'
                CHECK (state IN ('building', 'waiting_for_approval', 'published', 'refused', 'expired', 'failed')),
  -- What the run is doing now, in words, for get_report_status.
  current_step  text    NOT NULL DEFAULT 'starting' CHECK (length(current_step) BETWEEN 1 AND 100),
  pages_read    integer NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  orders_read   integer NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  -- The finished totals (by month, top products, top customers), saved once
  -- by the "save report" step.
  report        jsonb,
  approved_by   text    CHECK (length(approved_by) BETWEEN 1 AND 200),
  published_at  timestamptz,
  -- Why the run ended without publishing, in words the user can act on.
  ended_reason  text    CHECK (length(ended_reason) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  CHECK ((state = 'published') = (published_at IS NOT NULL AND approved_by IS NOT NULL))
);

CREATE INDEX sales_reports_org_created_idx ON sales_reports (org_id, created_at DESC);
-- start_sales_report looks for a run already going for the same year.
CREATE INDEX sales_reports_org_year_state_idx ON sales_reports (org_id, year, state);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Read and write rows only. No DELETE: a report's record is kept.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, CURRENT_USER;

COMMENT ON TABLE sales_reports IS 'One year-end sales report run (step 13): who started it, the Workflow''s progress, the saved totals and who approved publishing.';
