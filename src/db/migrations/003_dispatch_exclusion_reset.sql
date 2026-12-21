-- Phase 5/6: Exclusion cooldown timestamp for cycling dispatch back to nearest riders

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS dispatch_exclude_after timestamptz;
