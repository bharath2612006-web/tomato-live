# Architecture

Tomato Live assigns the nearest free rider to an order when the food is ready, and lets the
customer follow that rider live. This page covers the diagram, the data model and the trade-offs.
Each section links to a longer document in [`docs/`](docs/).

## System diagram

One TypeScript codebase (`apps/server`) runs as separate processes that share the same modules.
The web app (`apps/web`) is a client of the public API.

```mermaid
flowchart TB
  C["Customer, restaurant, rider and operations screens"]
  P["Payment provider"]
  subgraph API["API process"]
    direction LR
    H["HTTP routes<br/>JWT, validation, rate limits"]
    W["Payment webhook<br/>HMAC over raw bytes"]
    S["Live tracking<br/>Server-Sent Events"]
  end
  subgraph Worker["Worker process"]
    direction LR
    RL["Outbox relay"]
    DQ["Dispatch"]
    EX["Offer expiry"]
    SW["Sweeper, every 1 s"]
  end
  PG[("PostgreSQL + PostGIS<br/>source of truth")]
  RD[("Redis<br/>queues, live events, limits")]
  OS[("OSRM, optional<br/>road routes")]

  C -->|requests| H
  P -->|signed event| W
  S -->|live updates| C
  H & W -->|change + event| PG
  PG -->|new events| RL
  RL -->|jobs and live events| RD
  RD -->|jobs| DQ & EX
  DQ & EX & SW --> PG
  RD -->|live events| S
  API & Worker -.-> OS
```

| Process | Entry point | Job |
| --- | --- | --- |
| API | `apps/server/src/api/main.ts` | Requests, sign-in, webhook checks, rider pings, live streams. It never dispatches. |
| Worker | `apps/server/src/worker/main.ts` | Dispatch, offer expiry, retries, demand zones, cleanup |
| Simulation runner | `apps/server/src/sim/runner.ts` | Runs simulations through the public API |
| Web | `apps/web` | Customer, restaurant, rider and operations screens |

### From READY to a rider

1. The restaurant marks the order READY. The API saves the status and an outbox event in **one
   transaction**, then responds.
2. The worker reads the event and adds a dispatch job to the queue.
3. Dispatch locks the order, finds the nearest online rider with free capacity, reserves one slot
   and creates a 30-second offer.
4. The rider accepts, and the reserved slot becomes an assignment. If the offer is rejected or
   expires, the slot is released and the next nearest rider gets an offer.
5. If no rider is available, the order stays READY and is retried after 2 s, 4 s, 8 s and so on, up to 20 s.
   After 15 minutes it is cancelled and refunded.
6. If a rider accepts and then sends no location for 3 minutes before pickup, the order is taken
   back and offered to the next rider.

Because the event commits together with the status, a crash can delay a dispatch but not lose it. Every second the worker
also looks in PostgreSQL for waiting orders and queues them again, including those whose job has failed for good.
Events can be delivered more than once, so every consumer is safe to repeat.

More: [processes and sequence diagrams](docs/architecture.md),
[dispatch algorithm](docs/dispatch-algorithm.md).

## Data model

The main tables. The full schema is in
[`001_init.sql`](apps/server/db/migrations/001_init.sql) and the migrations after it.

```mermaid
erDiagram
  customers ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders ||--o| rider_locations : "latest position, one row"
  orders ||--o{ order_items : contains
  orders ||--o{ order_status_history : "status changes"
  orders ||--o{ dispatch_offers : "offered as"
  riders ||--o{ dispatch_offers : receives
  dispatch_offers ||--o| rider_assignments : "accepted as"
  riders ||--o{ rider_assignments : carries
  orders ||--o| payments : "paid by"
  orders ||--o{ payment_events : "webhook events"
  customers ||--o{ idempotency_keys : sends

  orders {
    uuid id PK
    text status
    text payment_status
    int total
    uuid rider_id FK
    timestamptz next_dispatch_at
    timestamptz waiting_since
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
    timestamptz last_seen
    timestamptz position_at
  }
  dispatch_offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status
    timestamptz expires_at
  }
  rider_assignments {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    uuid offer_id UK
    text status
  }
  payments {
    uuid id PK
    uuid order_id UK
    text provider_event_id UK
    int amount
  }
  idempotency_keys {
    uuid customer_id PK
    text operation PK
    text key PK
    text request_hash
  }
```

Money is stored as whole paise, never as floating point. All times are UTC.

### Rules the database enforces

| Rule | How |
| --- | --- |
| Never two riders for one order | Unique index on `rider_assignments (order_id)` where the assignment is ACTIVE |
| Never over a rider's capacity | `CHECK (load >= 0 AND load <= capacity)` on `riders`; a pending offer already counts towards `load` |
| One live offer per order | Unique index on `dispatch_offers (order_id)` where the offer is PENDING |
| No acceptance before payment | `CHECK` on `orders` that ties the status to the payment status |
| Each payment applied once | Unique event id, and one payment per order |
| No duplicate orders | Primary key on customer, operation and `Idempotency-Key` |

Every path locks the order row first, then its offers, then the rider. A late accept is rejected
by comparing the deadline with the database clock after the locks are held, so it doesn't matter
whether the expiry job has run. A rider who switched offline while holding an offer can't accept it.

More: [database design](docs/database-design.md), [concurrency](docs/concurrency.md).

### Order states

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, with `CANCELLED` as the other final state.
`checkTransition()` in
[`state-machine.ts`](apps/server/src/modules/orders/state-machine.ts) is the only place that
decides which changes are allowed and for whom.

## AI support

The model receives results from read-only tools and never queries the database itself. Each tool
checks that the order belongs to the signed-in customer.

`list_my_orders`, `get_order_details`, `get_order_status`, `get_payment_status`,
`get_rider_location`, `get_dispatch_history`, `get_delivery_eta`, `get_delay_reason`,
`get_order_timeline`, `get_cancellation_eligibility`, `find_food` for restaurants and menus, and `get_help_info` for
topics outside the order records (a refund request, a changed address, "who are you?"), which returns fixed sentences

The model chooses the tools. An answer about an order is written by the server from their results, so the model can't
add a status, time or cause of its own. Only a question that has nothing to do with an order may be answered in the
model's own words, and those are checked for anything about orders, money or promises first. [`grounding.ts`](apps/server/src/modules/support/grounding.ts) also
checks the model's text. If it contradicts the tool results, the model has misunderstood them, and
rules choose the tools instead; the answer is then labelled `deterministic`. The same happens when no model is
configured, the provider fails, or the answer takes longer than 12 seconds.

## Trade-offs

| Decision | Why | What it costs |
| --- | --- | --- |
| One codebase with a separate worker, not microservices | Offers, capacity and assignments change in a single transaction | All modules are released together |
| PostgreSQL row locks and constraints, not Redis locks | A Redis lock can expire while a slow transaction still runs; a row lock cannot | Every dispatch goes through one primary database |
| Rider positions in PostGIS, not Redis GEO | Position, freshness and capacity are checked in one query, with one source of truth | At about 100,000 riders the position index becomes the bottleneck; Redis would then buffer writes |
| Outbox table, not publishing straight to the queue | An order can't become READY without its dispatch event | A small delay, and possible repeats that consumers must tolerate |
| One offer at a time, not a broadcast to many riders | Follows the brief, and keeps "one rider per order" simple | A rider who ignores an offer costs that order 30 seconds |
| A pending offer reserves a slot | A rider can never be offered more than they can carry | The slot is unavailable while the rider decides |
| Server-Sent Events, not WebSocket | Tracking is one-way, and missed status events can be replayed after a reconnect | Riders send their position over normal HTTP requests |
| Nearest rider by straight-line distance | Dispatch never waits for a routing service | The nearest rider by road can be a different one |
| 503 with `Retry-After` for some reads under overload | Accepts and pings keep getting database connections | Clients must retry those reads |
| Fastify, `pg` and SQL migrations, not NestJS and Prisma | Locks, partial indexes and spatial queries are written directly in SQL | Queries aren't type-checked against the schema |

## Known limits

- Support answers are fixed sentences built from the tool results: always true to the data, but not a free conversation.
- Several API and worker copies were tested on one machine only, not on separate machines.
- Travel times assume an average of 22 km/h. There is no live traffic data.
- One worker relays outbox events at a time. Another takes over if it stops, but going faster would
  mean splitting the outbox by city or order.

More: [scaling to 100,000 riders](docs/scalability.md), [security](docs/security.md),
[measured results](docs/performance-results.md).
