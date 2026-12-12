-- 016: the event outbox (step 15, the MCP Events extension).
--
-- Two events tell a company's AI apps that something happened, instead of
-- the apps asking every hour:
-- - order.created            a new order (create_order, submit_draft);
-- - sales.threshold_reached  a month's sales crossed the company's
--                            sales_threshold setting (migration 007).
--
-- The transactional outbox pattern: an event is written HERE, in the SAME
-- transaction as the order that caused it. So:
-- - an order that rolls back takes its event with it (no event for an order
--   that doesn't exist);
-- - an order that commits always has its event, even if sending it later
--   fails (the Worker crashes, the queue is down): the row waits here, and
--   the next publish picks it up.
-- Delivery happens later, outside the tool call: events/poll reads this table
-- directly, and webhook deliveries go out through the events queue (see
-- src/events.ts and src/event-hub.ts). A slow client never slows create_order.
--
-- seq is the event's position, and the cursor clients store is built from
-- it. Within one company, seq order is commit order: create_order holds the
-- company's order-numbering lock (pg_advisory_xact_lock) until it commits, and
-- writes its events after taking it, so a reader can never see event N+1
-- committed while event N is still in flight. (Across companies the order
-- doesn't matter: a cursor only ever reads one company's rows.)
--
-- event_id is the event's stable id ("evt_<uuid>" on the wire): every copy of
-- one event carries it, so a client that receives it twice ignores the copy.
-- dedupe_key makes an event that must happen ONCE impossible to write twice:
-- sales.threshold_reached for one month and one threshold has the key
-- 'sales.threshold_reached:<YYYY-MM>:<threshold>', so the second, third...
-- order that month finds it there and writes nothing (ON CONFLICT DO NOTHING).
-- That key is "the last threshold sent", kept where the decision is made, in
-- the same transaction.
--
-- data is the small payload a model sees: ids, a total, a name. Never a
-- customer's email, city or anything the model can fetch with a tool when it
-- needs it. The CHECK keeps it small.
--
-- caused_by and request_id are the tenant envelope (with org_id): who made the
-- change, and the request it came from, so its logs can be found.
--
-- Like every business table: org_id first and in every key, row-level
-- security enabled and forced with the same company check, and the connector
-- may read, add and mark rows but never DELETE or TRUNCATE them.

CREATE TABLE event_outbox (
  org_id       text        NOT NULL CHECK (length(org_id) BETWEEN 1 AND 100),
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  event_id     uuid        NOT NULL,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  data         jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2048),
  dedupe_key   text        CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  caused_by    text        NOT NULL CHECK (length(caused_by) BETWEEN 1 AND 200),
  request_id   text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  -- When the publisher (the events queue consumer) first handed this event
  -- to the company's webhook subscriptions. NULL = not yet. Poll clients
  -- don't need it: they read by seq.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);

-- An event that must happen once per key (the threshold) can't be written twice.
CREATE UNIQUE INDEX event_outbox_org_dedupe_key ON event_outbox (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
-- events/poll and list_recent_events: one company's events of one name, by position.
CREATE INDEX event_outbox_org_name_seq_idx ON event_outbox (org_id, name, seq);
-- maxAgeMs and list_recent_events' since: by time.
CREATE INDEX event_outbox_org_occurred_idx ON event_outbox (org_id, occurred_at);

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Read, add and mark published. No DELETE: an event is a record of what happened.
GRANT SELECT, INSERT, UPDATE ON event_outbox TO stockroom_app;
REVOKE TRUNCATE ON event_outbox FROM PUBLIC, CURRENT_USER;

COMMENT ON TABLE event_outbox IS 'Step 15: events (order.created, sales.threshold_reached) written in the same transaction as the change that caused them, then delivered by poll or webhook.';
COMMENT ON COLUMN event_outbox.dedupe_key IS 'For an event that must happen once (a month crossing a threshold): the unique key that makes a second write change nothing.';
