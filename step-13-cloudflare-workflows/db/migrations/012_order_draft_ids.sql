-- 012: remember which draft an order came from (step 11, Durable Objects).
--
-- A draft order is built over several tool calls in the user's UserState
-- Durable Object (src/user-state.ts). Each draft has its own id. submit_draft
-- saves the order in Neon with that id, and only then clears the draft.
--
-- If the connection drops after the order is saved but before the draft is
-- cleared, the user (or the model) will call submit_draft again. Without this
-- column the retry would create a second, identical order. With it, the
-- retry finds the order that already carries the draft's id and returns it
-- instead (src/orders.ts, createOrder). So submitting a draft is idempotent:
-- calling it twice gives one order.
--
-- The unique index is the last line of defence: even two submits at the same
-- moment can't both insert an order for the same draft. It includes org_id
-- like every key, and leaves out orders made by create_order (no draft).
--
-- No new table and no new privilege: the connector could already insert
-- orders, and row-level security on orders (migration 006) covers the new
-- column too.

ALTER TABLE orders ADD COLUMN draft_id uuid;

CREATE UNIQUE INDEX orders_org_draft_id_key ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;

COMMENT ON COLUMN orders.draft_id IS
  'The UserState draft this order was submitted from (step 11), so a retried submit_draft returns this order instead of creating another. NULL for orders made by create_order.';
