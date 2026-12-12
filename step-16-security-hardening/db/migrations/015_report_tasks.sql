-- 015: sales reports as MCP tasks (step 14).
--
-- generate_sales_report starts the same SalesReportWorkflow as step 13's
-- start_sales_report, but as an MCP task (the Tasks extension): the client
-- gets a task handle at once (the task id IS report_id, the Workflow instance
-- id) and follows it with tasks/get. This migration adds what a task needs
-- on top of step 13's row. It only ADDS: every new column may be NULL or has
-- a default, so the rows step 13 writes (and any server that never heard of
-- tasks) keep working.
--
-- - kind: 'year_end' (step 13's run, which waits for an admin's approval and
--   is published to the company) or 'task' (generate_sales_report: a report
--   for the person who asked, no approval, never published).
-- - period_start, period_end: the months a task report covers (period_end is
--   the first day AFTER the last month). NULL for step 13's year reports,
--   which cover `year`.
-- - orders_total: how many orders the period has, counted when the run
--   starts, so progress is real ("750 of 1,180 orders"), not a guess.
-- - Three new states:
--     waiting_for_confirmation  the task asks the person (input_required)
--                               before reading a period longer than a year
--     ready                     a task report is finished (task: completed)
--     cancelled                 cancelled by the person, by no answer, or
--                               because the person lost the right to it
--
-- Like every business table: row-level security stays forced, and the
-- connector still may not DELETE.

ALTER TABLE sales_reports
  ADD COLUMN kind text NOT NULL DEFAULT 'year_end' CHECK (kind IN ('year_end', 'task')),
  ADD COLUMN period_start date,
  ADD COLUMN period_end date,
  ADD COLUMN orders_total integer CHECK (orders_total >= 0),
  ADD CONSTRAINT sales_reports_period_check CHECK (
    (period_start IS NULL AND period_end IS NULL)
    OR (period_start IS NOT NULL AND period_end IS NOT NULL AND period_start < period_end)
  );

-- The state list, with the three new states. (014 made this check without a
-- name, so Postgres called it sales_reports_state_check.)
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_state_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_state_check CHECK (
  state IN ('building', 'waiting_for_approval', 'published', 'refused', 'expired', 'failed',
            'waiting_for_confirmation', 'ready', 'cancelled')
);

-- Only a task report is ever ready; only a year-end report is ever published.
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_kind_state_check CHECK (
  (kind = 'task' AND state NOT IN ('waiting_for_approval', 'published'))
  OR (kind = 'year_end' AND state NOT IN ('waiting_for_confirmation', 'ready'))
);

COMMENT ON COLUMN sales_reports.kind IS 'year_end: step 13 run (approval, then published). task: generate_sales_report (step 14), an MCP task for the person who asked.';
