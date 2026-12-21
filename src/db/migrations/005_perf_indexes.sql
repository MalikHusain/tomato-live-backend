CREATE INDEX IF NOT EXISTS idx_offers_rider_pending
  ON offers (rider_id, created_at)
  WHERE status = 'pending';
