-- Phase 5: Dispatch outbox state column and ready-order index

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS dispatch_state text;

CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned
  ON orders (ready_at ASC)
  WHERE status = 'READY' AND rider_id IS NULL;
