-- Tomato Live: initial schema.
-- PostgreSQL is the source of truth for orders, payments, offers, assignments
-- and rider capacity. Invariants are enforced with constraints, not only code.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('CUSTOMER','RESTAURANT','RIDER','ADMIN')),
  email         citext UNIQUE,
  password_hash text,
  name          text NOT NULL,
  phone         text,
  -- 'demo' | 'eval' | 'sim:<run>' | NULL (real). Lets the simulator reset only its own data.
  tag           text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_tag_idx ON users (tag) WHERE tag IS NOT NULL;

-- Customers, restaurants and riders share their primary key with users:
-- the JWT subject *is* the actor id used in the URL (/api/riders/:id).
CREATE TABLE customers (
  id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  address    text,
  location   geography(Point, 4326),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  cuisine      text,
  address      text,
  image_url    text,
  rating       numeric(2,1),
  prep_minutes int NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 1 AND 120),
  location     geography(Point, 4326) NOT NULL,
  is_open      boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX restaurants_location_gix ON restaurants USING gist (location);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  description   text,
  category      text,
  price         int NOT NULL CHECK (price > 0),          -- paise (integer minor units)
  image_url     text,
  is_veg        boolean NOT NULL DEFAULT true,
  available     boolean NOT NULL DEFAULT true,
  sort_order    int NOT NULL DEFAULT 0
);
CREATE INDEX menu_items_restaurant_idx ON menu_items (restaurant_id, sort_order);

-- ---------------------------------------------------------------------------
-- Riders and capacity
-- ---------------------------------------------------------------------------
-- load = (PENDING offers) + (ACTIVE assignments). A pending offer reserves a
-- slot; acceptance converts the reservation into an assignment without
-- changing load. INVARIANT 2 is the CHECK below: no code path can push a
-- rider past capacity because the row update itself would fail.
CREATE TABLE riders (
  id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity   int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load       int NOT NULL DEFAULT 0,
  vehicle    text NOT NULL DEFAULT 'BIKE',
  -- Rider-controlled availability. Freshness (last ping) is checked separately.
  status     text NOT NULL DEFAULT 'ONLINE' CHECK (status IN ('ONLINE','OFFLINE')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT riders_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

-- High-frequency mutable data lives apart from long-lived business rows:
-- exactly one row per rider, updated in place (no unbounded history table).
CREATE TABLE rider_locations (
  rider_id    uuid PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  location    geography(Point, 4326) NOT NULL,
  heading     real,
  speed_mps   real,
  accuracy_m  real,
  recorded_at timestamptz NOT NULL,          -- client/device time of the fix
  last_seen   timestamptz NOT NULL           -- server time of the last ping
);
CREATE INDEX rider_locations_gix ON rider_locations USING gist (location);
CREATE INDEX rider_locations_last_seen_idx ON rider_locations (last_seen);

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES customers(id),
  restaurant_id    uuid NOT NULL REFERENCES restaurants(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING'
                   CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUNDED')),
  subtotal         int NOT NULL CHECK (subtotal >= 0),
  delivery_fee     int NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  total            int NOT NULL CHECK (total > 0),        -- paise
  currency         text NOT NULL DEFAULT 'INR',
  pickup_location  geography(Point, 4326) NOT NULL,
  dropoff_location geography(Point, 4326) NOT NULL,
  dropoff_address  text,
  notes            text,
  rider_id         uuid REFERENCES riders(id),
  zone             text,                                  -- H3 cell of the pickup (surge)
  dispatch_attempts int NOT NULL DEFAULT 0,
  next_dispatch_at timestamptz,
  cancel_reason    text,
  cancelled_by     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- Structural guards on the state machine (the application enforces the
  -- full transition table; these make impossible states unrepresentable).
  CONSTRAINT orders_paid_before_accept CHECK (status IN ('PLACED','CANCELLED') OR payment_status IN ('PAID','REFUNDED')),
  CONSTRAINT orders_rider_when_moving CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  CONSTRAINT orders_total_sum CHECK (total = subtotal + delivery_fee)
);
CREATE INDEX orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_idx ON orders (rider_id) WHERE rider_id IS NOT NULL;
CREATE INDEX orders_active_status_idx ON orders (status, created_at) WHERE status NOT IN ('DELIVERED','CANCELLED');
-- The dispatch sweeper scans exactly this set: READY, unassigned, due.
CREATE INDEX orders_dispatch_queue_idx ON orders (next_dispatch_at, ready_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE order_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id uuid REFERENCES menu_items(id),
  name         text NOT NULL,
  unit_price   int NOT NULL CHECK (unit_price >= 0),
  quantity     int NOT NULL CHECK (quantity BETWEEN 1 AND 50)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE order_status_history (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status text,
  to_status   text NOT NULL,
  actor_role  text NOT NULL,
  actor_id    uuid,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_status_history_order_idx ON order_status_history (order_id, id);

-- ---------------------------------------------------------------------------
-- Idempotency (scoped to customer + operation)
-- ---------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  customer_id     uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  operation       text NOT NULL,
  key             text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash    text NOT NULL,
  response_status int NOT NULL,
  response_body   jsonb NOT NULL,
  order_id        uuid REFERENCES orders(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (customer_id, operation, key)
);
CREATE INDEX idempotency_keys_expiry_idx ON idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- Dispatch: offers and assignments
-- ---------------------------------------------------------------------------
CREATE TABLE dispatch_offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_m   int,
  is_batch     boolean NOT NULL DEFAULT false,
  attempt      int NOT NULL DEFAULT 1,
  decision     jsonb,                         -- why this rider (nearest / batch / surge radius)
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz,
  CONSTRAINT offers_expiry_after_create CHECK (expires_at > created_at),
  CONSTRAINT offers_responded_when_final CHECK (status = 'PENDING' OR responded_at IS NOT NULL)
);
-- INVARIANT 5: at most one live offer per order.
CREATE UNIQUE INDEX dispatch_offers_one_pending_per_order ON dispatch_offers (order_id) WHERE status = 'PENDING';
CREATE INDEX dispatch_offers_rider_pending_idx ON dispatch_offers (rider_id, expires_at) WHERE status = 'PENDING';
CREATE INDEX dispatch_offers_expiry_idx ON dispatch_offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX dispatch_offers_order_idx ON dispatch_offers (order_id, created_at);

CREATE TABLE rider_assignments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id    uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  offer_id    uuid NOT NULL UNIQUE REFERENCES dispatch_offers(id),
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','COMPLETED','CANCELLED')),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  CONSTRAINT assignments_released_when_final CHECK (status = 'ACTIVE' OR released_at IS NOT NULL)
);
-- INVARIANT 1: at most one active assignment per order.
CREATE UNIQUE INDEX rider_assignments_one_active_per_order ON rider_assignments (order_id) WHERE status = 'ACTIVE';
CREATE INDEX rider_assignments_rider_active_idx ON rider_assignments (rider_id) WHERE status = 'ACTIVE';

-- Planned stop sequence for a rider carrying more than one order (batching).
CREATE TABLE rider_routes (
  rider_id       uuid PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  stops          jsonb NOT NULL,              -- [{order_id, kind: PICKUP|DROPOFF, lat, lng}]
  total_distance_m int NOT NULL,
  batched        boolean NOT NULL DEFAULT false,
  extra_distance_m int,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Dispatch audit trail (offers issued, expired, no-rider, surge decisions...)
CREATE TABLE dispatch_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid REFERENCES orders(id) ON DELETE CASCADE,
  rider_id   uuid,
  offer_id   uuid,
  type       text NOT NULL,
  details    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dispatch_events_order_idx ON dispatch_events (order_id, id);
CREATE INDEX dispatch_events_created_idx ON dispatch_events (created_at);

-- ---------------------------------------------------------------------------
-- Payments
-- ---------------------------------------------------------------------------
-- One successful payment per order, whatever the provider event id
-- (prevents double processing via a *different* event id).
CREATE TABLE payments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  provider_event_id text NOT NULL UNIQUE,
  amount            int NOT NULL CHECK (amount > 0),
  currency          text NOT NULL DEFAULT 'INR',
  status            text NOT NULL CHECK (status IN ('SUCCEEDED','REFUNDED')),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Every *verified* provider event id is stored once (replay protection).
-- Unverified (forged/stale) requests never reach this table, so a forged
-- request can never "burn" an id and block the genuine event.
CREATE TABLE payment_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid,
  amount      int,
  outcome     text NOT NULL,       -- APPLIED | IGNORED_ALREADY_PAID | RECORDED
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Rejections (bad signature, stale, amount mismatch...) for ops visibility.
CREATE TABLE payment_rejections (
  id         bigserial PRIMARY KEY,
  event_id   text,
  reason     text NOT NULL,
  remote_ip  text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_rejections_created_idx ON payment_rejections (created_at);

-- ---------------------------------------------------------------------------
-- Transactional outbox
-- ---------------------------------------------------------------------------
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  topic        text NOT NULL,
  aggregate_id uuid,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  published_at timestamptz,
  attempts     int NOT NULL DEFAULT 0
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
CREATE INDEX outbox_published_idx ON outbox (published_at) WHERE published_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Support, ops, audit
-- ---------------------------------------------------------------------------
CREATE TABLE support_conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  order_id    uuid REFERENCES orders(id) ON DELETE CASCADE,
  question    text NOT NULL,
  answer      text NOT NULL,
  mode        text NOT NULL CHECK (mode IN ('llm','deterministic')),
  tool_calls  jsonb NOT NULL DEFAULT '[]',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_conversations_customer_idx ON support_conversations (customer_id, created_at DESC);

CREATE TABLE delay_classifications (
  order_id      uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  category      text NOT NULL,
  confidence    real NOT NULL,
  evidence      jsonb NOT NULL,
  classified_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delay_classifications_category_idx ON delay_classifications (category);

CREATE TABLE audit_logs (
  id         bigserial PRIMARY KEY,
  actor_id   uuid,
  actor_role text NOT NULL,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text,
  details    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);
