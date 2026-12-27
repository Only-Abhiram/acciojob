CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE actor_role AS ENUM ('customer', 'restaurant', 'rider', 'admin');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE order_status AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role actor_role NOT NULL,
  lat double precision,
  lng double precision,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS riders (
  actor_id uuid PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  capacity integer NOT NULL CHECK (capacity > 0)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors(id),
  restaurant_id uuid NOT NULL REFERENCES actors(id),
  total numeric(12, 2) NOT NULL CHECK (total >= 0),
  status order_status NOT NULL DEFAULT 'PLACED',
  paid_at timestamptz,
  rider_id uuid REFERENCES actors(id),
  delivery_lat double precision NOT NULL DEFAULT 0,
  delivery_lng double precision NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_customer_created_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant_status_idx ON orders (restaurant_id, status);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id uuid NOT NULL REFERENCES actors(id),
  key text NOT NULL,
  payload_hash text NOT NULL,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  amount numeric(12, 2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES actors(id),
  status text NOT NULL CHECK (status IN ('offered', 'accepted', 'expired', 'rejected')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_open_per_order_idx ON offers (order_id) WHERE status = 'offered';
CREATE INDEX IF NOT EXISTS offers_rider_status_idx ON offers (rider_id, status);

CREATE TABLE IF NOT EXISTS assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES actors(id),
  offer_id uuid NOT NULL UNIQUE REFERENCES offers(id),
  status text NOT NULL CHECK (status IN ('reserved', 'active', 'completed', 'released')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS assignments_one_active_per_order_idx
  ON assignments (order_id) WHERE status IN ('reserved', 'active');
CREATE INDEX IF NOT EXISTS assignments_rider_active_idx
  ON assignments (rider_id) WHERE status IN ('reserved', 'active');

CREATE TABLE IF NOT EXISTS support_delay_reasons (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
