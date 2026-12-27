ALTER TABLE offers
  ADD COLUMN IF NOT EXISTS responded_at timestamptz;

CREATE TABLE IF NOT EXISTS dispatch_outbox (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX IF NOT EXISTS dispatch_outbox_pending_idx
  ON dispatch_outbox (id) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS order_status_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status order_status,
  to_status order_status NOT NULL,
  changed_by uuid REFERENCES actors(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_status_events_order_created_idx
  ON order_status_events (order_id, created_at DESC);
