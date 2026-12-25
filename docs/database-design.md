# Database design

Schema: `apps/server/db/migrations/001_init.sql`. Migrations are plain SQL files run in
order by `src/db/migrate.ts` and tracked in `schema_migrations`; each file runs in a
transaction. All timestamps are `timestamptz` (UTC). Money is **integer paise** everywhere
(`int`, `CHECK > 0`), and floats are never used for money.

```mermaid
erDiagram
  users ||--o| customers : "is a"
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  restaurants ||--o{ menu_items : sells
  riders ||--o| rider_locations : "current fix (1 row)"
  customers ||--o{ orders : places
  restaurants ||--o{ orders : fulfils
  riders ||--o{ orders : "rider_id (when assigned)"
  orders ||--o{ order_items : contains
  orders ||--o{ order_status_history : "audit trail"
  orders ||--o{ dispatch_offers : "offered to riders"
  dispatch_offers ||--o| rider_assignments : "accepted → assignment"
  orders ||--o{ rider_assignments : ""
  orders ||--o{ dispatch_events : "dispatch audit"
  orders ||--o| payments : "settled by"
  orders ||--o{ payment_events : "webhook events"
  customers ||--o{ idempotency_keys : "scoped by customer"
  orders ||--o| delay_classifications : "ops classification"

  users ||--o{ auth_sessions : "signed-in devices"
  auth_sessions ||--o{ refresh_tokens : "rotated, hashes only"

  users {
    uuid id PK
    text role
    citext email UK
    text password_hash
    text google_sub UK
    text tag
  }
  riders {
    uuid id PK
    int capacity
    int load
    text status
  }
  rider_locations {
    uuid rider_id PK
    geography location
    timestamptz recorded_at
    timestamptz last_seen
    timestamptz position_at
    timestamptz device_time
  }
  orders {
    uuid id PK
    text status
    text payment_status
    int subtotal
    int delivery_fee
    int total
    geography pickup_location
    geography dropoff_location
    uuid rider_id
    text zone
    timestamptz next_dispatch_at
    timestamptz waiting_since
  }
  dispatch_offers {
    uuid id PK
    uuid order_id
    uuid rider_id
    text status
    int distance_m
    timestamptz expires_at
    jsonb decision
  }
  rider_assignments {
    uuid id PK
    uuid order_id
    uuid rider_id
    uuid offer_id UK
    text status
  }
  payments {
    uuid id PK
    uuid order_id UK
    text provider_event_id UK
    int amount
  }
  payment_events {
    text id PK
    text type
    uuid order_id
    int amount
    text outcome
  }
  idempotency_keys {
    uuid customer_id PK
    text operation PK
    text key PK
    text request_hash
    jsonb response_body
    timestamptz expires_at
  }
  outbox {
    bigint id PK
    jsonb payload
    timestamptz published_at
    int attempts
    timestamptz next_attempt_at
    timestamptz failed_at
    text last_error
    int replays
  }
```

## Separation of hot and cold data

| Kind | Table | Growth policy |
| --- | --- | --- |
| High-frequency, mutable | `rider_locations`: **one row per rider**, upserted on every ping | Bounded by rider count; no raw history kept |
| Business records | `orders`, `order_items`, `payments`, `rider_assignments`, `dispatch_offers` | Permanent |
| Audit | `order_status_history`, `dispatch_events` | `dispatch_events` pruned after 7 days; "no rider" misses are logged sparsely (first 3, then every 10th) |
| Delivery plumbing | `outbox` | Published rows deleted after 24 h; failed ones stay until an administrator resolves them |
| Idempotency | `idempotency_keys` | `expires_at` = 24 h, then purged |
| Security log | `payment_rejections` | 7 days |

The retention job runs in the worker every 10 minutes (`src/worker/retention.ts`).

## Constraints that carry invariants

| Constraint | Meaning |
| --- | --- |
| `riders_load_within_capacity CHECK (load >= 0 AND load <= capacity)` | A rider can never be over capacity, even with buggy code |
| `dispatch_offers_one_pending_per_order` UNIQUE `(order_id) WHERE status='PENDING'` | At most one live offer per order |
| `rider_assignments_one_active_per_order` UNIQUE `(order_id) WHERE status='ACTIVE'` | Never two riders for one order |
| `rider_assignments.offer_id UNIQUE` | One assignment per accepted offer |
| `orders_paid_before_accept` | Beyond PLACED (other than CANCELLED) requires PAID or REFUNDED |
| `orders_rider_when_moving` | PICKED_UP or DELIVERED requires a rider |
| `orders_total_sum CHECK (total = subtotal + delivery_fee)` | Money is internally consistent |
| `payments.order_id UNIQUE`, `payments.provider_event_id UNIQUE`, `payment_events.id PK` | Each order is paid once; each provider event is processed once |
| `idempotency_keys PK (customer_id, operation, key)` | Idempotency scoped per customer and operation |
| `offers_expiry_after_create`, `offers_responded_when_final`, `assignments_released_when_final` | State and timestamps stay coherent |

`users.google_sub` (migration 005) is Google's permanent id for a person. Being unique, it also makes
simultaneous first sign-ins create one account.
`auth_sessions` and `refresh_tokens` (migration 003) hold login sessions; `rider_routes.geometry`
and `basis` (migration 002) hold the planned road path and how it was measured.
`rider_locations.position_at` and `device_time` (migration 006) separate "in contact" from "has a recent
position". `outbox.failed_at`, `next_attempt_at`, `last_error` and `replays` (migration 007) keep events that
could not be published. `test/integration/migrations.test.ts` upgrades a database from migration 005 with data in it.

## Indexes and the queries they serve

| Index | Query |
| --- | --- |
| `rider_locations_gix` GiST `(location)` | Nearest-rider KNN `ORDER BY location <-> point` with `ST_DWithin` (dispatch) |
| `rider_locations_last_seen_idx` | Offline announcements and freshness scans |
| `restaurants_location_gix` GiST | "Restaurants near you" |
| `orders_dispatch_queue_idx (next_dispatch_at, ready_at) WHERE status='READY' AND rider_id IS NULL` | Sweeper `dueOrders()`, oldest first |
| `orders_active_status_idx (status, created_at) WHERE status NOT IN (DELIVERED, CANCELLED)` | Ops overview, delay classification |
| `orders_customer_idx`, `orders_restaurant_idx`, `orders_rider_idx` | "My orders" per role, kitchen board |
| `dispatch_offers_rider_pending_idx (rider_id, expires_at) WHERE PENDING` | `GET /api/riders/:id/offers` |
| `dispatch_offers_expiry_idx (expires_at) WHERE PENDING` | Sweeper `expireOverdueOffers()` |
| `rider_assignments_rider_active_idx WHERE ACTIVE` | Rider's active route, batching |
| `outbox_unpublished_idx (id) WHERE published_at IS NULL` | Relay drain |
| `outbox_retry_idx (aggregate_id, id) WHERE published_at IS NULL AND attempts > 0` | Holding back later events of an order whose event failed |
| `outbox_aggregate_idx (aggregate_id, id)` | Version of a tracking snapshot (the order's newest event) |
| `orders_created_idx (created_at)` | Newest orders for operations, arrivals per demand zone |
| `orders_updated_idx (updated_at)` | Last 24 hours on the operations overview, dispatch delay per zone |
| `dispatch_offers_responded_idx (responded_at)` | Offers accepted and expired in the last hour |
| `rider_assignments_done_idx (rider_id, released_at) WHERE COMPLETED` | A rider's completed deliveries |

Partial indexes keep the hot sets small: pending offers and waiting orders are a tiny
fraction of all rows.

## Location writes

Pings that arrive together are written in **one multi-row statement** (`modules/riders/location-writer.ts`).
Simplified, for one rider:

```sql
insert into rider_locations … values (…, clock_timestamp(), clock_timestamp())
on conflict (rider_id) do update set
  location    = case when <newer> then excluded.location else cur.location end,
  …
  last_seen   = clock_timestamp(),                                        -- any contact
  position_at = case when <newer, and not the same reading again> then clock_timestamp() else cur.position_at end
```

- Out-of-order fixes (older `recorded_at`) are kept out of the position but still prove
  that the rider is connected, through `last_seen`.
- `position_at` moves only with a new position. A phone that keeps repeating one old fix stays
  "connected" but gets no new orders after 60 s.
- Device clocks in the future are clamped to server time + 5 s. The clock as sent is kept in
  `device_time`, to tell a repeated reading from a new one.
- Freshness is always judged with the **database clock** at query time (`modules/dispatch/eligibility.ts`, the
  one place that defines it), so offline detection doesn't depend on any cleanup job running on time.
- Location fan-out (SSE, ETA) runs after the response, off the request path.
- Riders that go silent stay ONLINE in `riders.status` (their intent) but are ineligible by
  the age of their last contact and position. Availability (`POST /api/riders/:id/availability`) is the explicit toggle.

## Order state machine

```mermaid
stateDiagram-v2
  [*] --> PLACED: POST /api/orders (payment PENDING)
  PLACED --> ACCEPTED: restaurant/admin, only if payment PAID
  ACCEPTED --> READY: restaurant/admin (outbox → dispatch)
  READY --> PICKED_UP: assigned rider only
  PICKED_UP --> DELIVERED: assigned rider only (releases capacity)
  PLACED --> CANCELLED: customer · restaurant · admin
  ACCEPTED --> CANCELLED: customer · restaurant · admin
  READY --> CANCELLED: restaurant · admin (closes pending offer, releases assignment)
  PICKED_UP --> CANCELLED: admin only
  DELIVERED --> [*]
  CANCELLED --> [*]
```

Payment status (`PENDING → PAID | FAILED`, later `REFUNDED`) is separate from order status.
Repeating the same transition is an idempotent no-op (200); skipping, going backwards or
moving a terminal order returns 409 with a specific code. Riders cannot cancel; they reject
offers instead.
