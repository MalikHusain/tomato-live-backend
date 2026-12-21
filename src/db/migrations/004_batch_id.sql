ALTER TABLE orders ADD COLUMN IF NOT EXISTS batch_id uuid;
CREATE INDEX IF NOT EXISTS idx_orders_batch_id ON orders (batch_id) WHERE batch_id IS NOT NULL;
