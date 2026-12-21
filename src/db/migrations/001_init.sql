-- Tomato Live initial relational schema

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS riders (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity int NOT NULL CHECK (capacity > 0),
  reserved_slots int NOT NULL DEFAULT 0,
  is_online boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  -- Hard safety net: DB refuses any update that violates rider capacity bounds
  CONSTRAINT riders_reserved_slots_check CHECK (reserved_slots >= 0 AND reserved_slots <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  total numeric(12, 2) NOT NULL CHECK (total >= 0),
  delivery_fee numeric(12, 2) NOT NULL DEFAULT 0,
  surge_multiplier numeric(6, 2) NOT NULL DEFAULT 1.00,
  delivery_lat double precision NOT NULL,
  delivery_lng double precision NOT NULL,
  status text NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'paid', 'refunded')),
  payment_id text,
  rider_id uuid REFERENCES users(id),
  batched_with uuid REFERENCES orders(id),
  dispatch_attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  promised_eta_at timestamptz,
  delay_reason text,
  delay_evidence jsonb,
  version int NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type text NOT NULL,
  from_status text,
  to_status text,
  actor text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'expired', 'rejected', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz
);

-- Critical concurrency guard: DB itself prevents >1 pending or accepted offer per order
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_live_per_order
  ON offers (order_id)
  WHERE status IN ('pending', 'accepted');

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  request_hash text NOT NULL,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id text PRIMARY KEY,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  type text NOT NULL,
  amount numeric(12, 2),
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rider_location_history (
  id bigserial PRIMARY KEY,
  rider_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_rider_active
  ON orders (rider_id)
  WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS idx_offers_pending_expires
  ON offers (expires_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_order_events_order_at ON order_events (order_id, at);
CREATE INDEX IF NOT EXISTS idx_rider_location_history_rider_at ON rider_location_history (rider_id, at DESC);
