# Architecture details

The short version, with the data model and trade-offs, is in [`ARCHITECTURE.md`](../ARCHITECTURE.md).

Tomato Live is a **modular monolith**: one TypeScript codebase (`apps/server`) with three
independently runnable processes that share the same domain modules, plus a Next.js
frontend (`apps/web`).

| Process | Entry point | Responsibility |
| --- | --- | --- |
| API | `src/api/main.ts` | HTTP API, auth, validation, SSE gateway, location ingestion, webhook verification. Never dispatches. |
| Dispatch worker | `src/worker/main.ts` | Outbox relay, BullMQ consumers (dispatch, offer expiry), expiry/retry sweeper, surge zones, retention, heartbeat. |
| Simulation runner | `src/sim/runner.ts` | Executes simulation runs queued from the UI by driving the **public HTTP API** (same code as `pnpm simulate`). |
| Web | `apps/web` | Ops command center, customer app, kitchen board, rider app, simulation lab, system health. |

PostgreSQL + PostGIS is the source of truth for orders, payments, offers, assignments,
rider capacity and current rider locations. Redis carries queues (BullMQ), pub/sub fan-out,
per-order replay streams, rate-limit counters and small caches. Losing Redis loses no
business state.

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app]:::c
    K[Kitchen board]:::c
    R[Rider app / evaluator]:::c
    O[Ops + sim lab]:::c
    P[Payment provider<br/>mock or real]:::c
  end
  subgraph API["API process(es)"]
    H[HTTP routes<br/>auth · zod · rate limit]
    S[SSE gateway]
    W[Webhook verify<br/>raw-body HMAC]
  end
  subgraph Worker["Dispatch worker(s)"]
    RL[Outbox relay]
    DQ[Dispatch consumer]
    EX[Offer-expiry consumer]
    SW[Sweeper 1s<br/>overdue offers · retries]
    Z[Surge zones 5s]
  end
  PG[(PostgreSQL + PostGIS<br/>orders · offers · assignments<br/>rider_locations · outbox)]
  RD[(Redis<br/>BullMQ · pub/sub · streams · limits)]

  C & K & R & O --> H
  P --> W
  H -->|tx: state change + outbox row| PG
  W -->|tx: payment + outbox row| PG
  PG -->|500 ms poll| RL
  RD -->|wake-up| RL
  RL -->|publish| RD
  RL -->|enqueue| RD
  RD --> DQ & EX
  DQ -->|SELECT … FOR UPDATE<br/>atomic reservation| PG
  EX --> PG
  SW --> PG
  RD -->|pub/sub| S
  S -->|events| C & K & R & O
classDef c fill:#fff,stroke:#d7322d
```

## Request → event → side effect

Every state change follows one pattern (`src/lib/outbox.ts` → `emit()`):

1. The HTTP handler validates input (zod), authorizes the actor, and runs **one
   transaction** that changes business rows **and** inserts an `outbox` row.
2. After the commit, a Redis message wakes the relay in the worker. A 500 ms poll covers a
   missed message. (PostgreSQL `NOTIFY` was removed: it takes a database-wide lock at commit,
   so commits queued behind each other while holding their row locks.)
   One worker relays at a time (`src/worker/relay.ts`), guarded by a transaction-scoped
   advisory lock. If that worker dies, the lock goes with its connection and another worker
   takes over. Events of one order go out in commit order; different orders go in parallel.
3. For each event the relay:
   - publishes to Redis pub/sub (live SSE),
   - appends status events to a per-order Redis Stream (`Last-Event-ID` replay),
   - triggers reactions: `order.ready` enqueues a dispatch job, `offer.created` schedules
     an expiry job, and capacity release re-kicks waiting orders,
   - and, for stage changes, queues a fresh ETA. That runs beside the relay, newest state per
     order, so slow ETA work never holds events back.
4. The row is marked published only after all of that succeeds. Delivery is
   **at-least-once**, and every consumer is idempotent (see `concurrency.md`).
5. An event that fails is tried again after 1, 2, 4 … 60 s, and later events of the same order wait
   behind it, so nobody sees them out of order. After ten attempts it is marked failed, never published. It
   shows on the System page and in `GET /api/ops/outbox/failed` until an administrator sends it again
   (`POST /api/ops/outbox/retry`, audited). While Redis itself is away, nothing counts as an attempt.

Because the outbox row commits atomically with the state change, a crash can only delay
an event, never lose it. That is why dispatch can never be "forgotten" for a READY order.
The 1 s sweeper also re-enqueues any READY order whose `next_dispatch_at` is due. A second job for
an order is ignored while its first is waiting, running or being retried, but not once that job has
failed for good (five attempts in about 8 s), so an outage of PostgreSQL can't leave an order behind.

## Running several instances

```bash
docker compose -f docker-compose.yml -f docker-compose.multi.yml --profile app up -d
```

starts two APIs and two workers behind a small balancer (`infrastructure/multi/balancer.mjs`,
for local tests; use your platform's balancer in production). Nothing needs sticky sessions:
state is in PostgreSQL, and rate limits, live events, replay streams and heartbeats are in
Redis. The sweeper and retention run in every worker and are safe to repeat; zones and the checks for
silent riders run in one worker at a time.

## Road routes

`lib/routing.ts` asks a self-hosted OSRM for the shortest road and its shape (400 ms limit).
Three failures in a row stop calls for 10 s. Without an answer, the distance is straight
line × `ROAD_FACTOR` (1.5). Every response carries `basis`: `road_route` or
`estimated_road_distance`. The routing service is never called inside a database transaction,
and dispatch does not use it.

## Directories

```text
apps/server/src/api      API process            apps/server/db/migrations   SQL migrations, never edited after release
apps/server/src/worker   worker process         apps/server/test            unit, integration, concurrency
apps/server/src/sim      simulation runner      apps/web                    Next.js app; browser tests in e2e/
apps/server/src/modules  business logic         scripts                     simulator, load tests, smoke test, probe
apps/server/src/lib      Redis, queues, limits  infrastructure              Dockerfiles, balancer, road routing
```

## Modules (`apps/server/src/modules`)

| Module | Key files | Notes |
| --- | --- | --- |
| auth | `auth.ts`, `sessions.ts`, `routes.ts` | JWT (HS256, `jose`), rotating refresh sessions, argon2id, role guards, `actorOf()` |
| orders | `state-machine.ts`, `service.ts`, `serialize.ts` | `checkTransition()` is the single transition authority; idempotent `createOrder()` |
| payments | `signature.ts`, `service.ts` | `verifySignature()` (timing-safe, tolerance), `handleWebhook()` |
| riders | `service.ts`, `location-writer.ts` | `ingestLocation()`, batched upserts, `acceptOffer()`, `rejectOffer()`, availability |
| dispatch | `engine.ts`, `eligibility.ts`, `capacity.ts`, `route-planner.ts`, `surge.ts` | `dispatchOrder()`, `expireOffer()`, who may take an order, batching, H3 surge |
| tracking | `snapshot.ts`, `order-feed.ts`, `live.ts`, `eta.ts`, `hub.ts`, `sse.ts` | SSE gateway, each change once and in order, ETA with smoothing, one Redis subscriber per process |
| support | `tools.ts`, `service.ts`, `llm.ts`, `delays.ts` | Tool-calling LLM plus a grounded deterministic fallback; delay classifier |
| ops / sim / eval | | Dashboards, simulation control, evaluator actors |

## Sequence: order to doorstep

```mermaid
sequenceDiagram
  autonumber
  participant Cu as Customer
  participant API
  participant PG as Postgres
  participant Wk as Worker
  participant Rd as Rider
  Cu->>API: POST /api/orders (Idempotency-Key)
  API->>PG: tx: idempotency key + order(PLACED, payment PENDING) + outbox
  Note over API: Payment provider → POST /api/payments/webhook (signed)
  API->>PG: tx: claim event id + mark PAID + outbox
  Note over API: Restaurant → status ACCEPTED, then READY
  API->>PG: tx: READY + outbox(order.ready)
  API-->>Wk: Redis wake-up → relay reads outbox → BullMQ dispatch job
  Wk->>PG: tx: lock order, KNN candidates, reserve rider slot, insert offer (expires in 30 s)
  Wk-->>Rd: offer via SSE (and GET /api/riders/:id/offers)
  Rd->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: tx: lock order → offer → rider, check deadline and availability, create assignment
  API-->>Cu: SSE rider_assigned, rider_location, eta_updated …
  Rd->>API: status PICKED_UP → DELIVERED (capacity released exactly once)
```

## Offer expiration

```mermaid
sequenceDiagram
  participant Wk as Worker
  participant PG as Postgres
  participant Rd as Rider
  Wk->>PG: insert offer (PENDING, expires_at = now+30s), reserve slot
  Wk->>Wk: BullMQ delayed job expire-<offerId> (+250 ms)
  alt rider accepts in time
    Rd->>PG: accept tx (expires_at > clock_timestamp()) → ACCEPTED
    Wk->>PG: expiry job finds status≠PENDING → no-op
  else timer fires first
    Wk->>PG: guarded UPDATE … WHERE status='PENDING' AND expires_at<=clock_timestamp()
    Wk->>PG: release slot, next_dispatch_at=now → next nearest rider
    Rd->>PG: late accept → 409 OFFER_EXPIRED
  else expiry job lost or delayed
    Note over PG: accept tx still rejects (DB clock check)<br/>1 s sweeper expires overdue offers
  end
```

## Live tracking

```mermaid
sequenceDiagram
  participant Cu as Customer browser
  participant API as Any API instance
  participant RD as Redis
  participant Rd as Rider
  Cu->>API: GET /api/orders/:id/track (Bearer, Last-Event-ID?)
  API->>API: authorize (customer owns order)
  API->>RD: SUBSCRIBE ch:order:id (before snapshot, so no gap)
  API->>RD: XRANGE xs:order:id after Last-Event-ID (replay)
  API-->>Cu: missed status events, then snapshot (order, rider, ETA, timeline)
  Rd->>API: POST location (every 5 s)
  API->>RD: PUBLISH rider_location + eta_updated (off request path)
  RD-->>API: fan-out to every instance's subscriber
  API-->>Cu: event: rider_location / eta_updated / heartbeat (15 s)
```

- **Order.** An event's `id` is its outbox id. All events of an order are written under that order's row lock,
  so a higher id is always a later change. `order-feed.ts` drops anything at or below the last id it sent, which
  makes repeats from the relay and from a reconnect harmless.
- **Snapshots** carry the id of the newest event they include, so an older event can't follow them.
- **Positions and ETAs** carry the event and the position they were computed from. An ETA for an earlier stage or
  an earlier position is dropped.
- **Silence.** A silent rider sends nothing that could update the page, so the worker does
  (`worker/silence.ts`): once when the position is older than 20 s, and once after 60 s, when the arrival time is
  withdrawn.
- **Losing Redis.** When the subscription comes back, every open stream reads its state again, spread over 1 s.

## AI support tool-calling

```mermaid
flowchart LR
  Q[POST /api/support/ask<br/>question + order_id] --> A{actor owns order?}
  A -- no --> X[404, no data]
  A -- yes --> M{LLM configured?}
  M -- yes --> L[LLM with 11 read-only tools<br/>identity bound server-side]
  L -->|tool calls| T[tools.ts → SQL scoped to actor]
  T --> L
  L --> V[validateAnswer: the model's own text<br/>must match the tool results]
  V -- mismatch, failed tool or provider error --> D
  M -- no --> D[Rules choose the tools]
  V -- ok --> R[The server writes the answer<br/>from the tool results]
  D --> R
```

The model only decides **which tools** answer the question. Its own text is checked and then thrown away:
every sentence about an order is written by `writeAnswer()` from tool results. A false claim that the check
misses can therefore not reach anyone. All tools are bound to one order, chosen before the model is asked, so
facts of two orders can't be mixed. Topics outside the order records, such as a refund or a new address, are answered
with fixed sentences from `get_help_info`: the model names the topic, never the promise.

There is one exception. A question that has nothing to do with an order ("what is the capital of France?") may be
answered in the model's own words. The server allows it only if the model used no other tool, the question has no word
about orders, and the text says nothing about orders, riders, money, promises or contact details (`isGeneralTalk()`).
Otherwise the rules answer. `LLM_DAILY_LIMIT` caps how many questions a day may use the model.

## Delivery guarantees (honest version)

- **Outbox to Redis:** at-least-once. Duplicates are possible after a crash between publish
  and commit. Consumers dedupe through DB state, and BullMQ ignores a second job for the same order, rider or offer.
- **Dispatch jobs:** at-least-once. `dispatchOrder()` is idempotent: it takes the order row
  lock, and an existing unexpired PENDING offer means "skip". If a worker is killed in the middle of
  a dispatch job, BullMQ hands the job to a worker again after up to 60 s.
- **SSE:** best-effort live delivery. Status events are replayable from the per-order stream
  (`Last-Event-ID`); location and ETA events are droppable by design, since newer ones
  supersede them.
- **Exactly-once effects** are guaranteed only where they matter, by database constraints
  and guarded updates: one assignment per order, capacity never exceeded, each payment
  applied once, each slot released once.
