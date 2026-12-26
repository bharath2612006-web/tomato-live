# Tomato Live

Order dispatch and live tracking for food delivery. When food is ready, the nearest free rider gets a
30-second offer within a fraction of a second. The **database** refuses to give an order to two riders, or a
rider more than they can carry. Customers see their rider move live, with an estimated arrival time that
is left out when there isn't enough data for one.

## Try it

| | |
| --- | --- |
| **Live link** | https://tomato-live-app.duckdns.org (website and API on one address) |
| **API docs** | https://tomato-live-app.duckdns.org/docs |
| **On your computer** | [Run it](#run-it), then open http://localhost:3200 |

**Test logins**, all with the password `Tomato@123`. The start page signs you in to each with one click:

| Role | Account | Page |
| --- | --- | --- |
| Customer | `asha@demo.tomato.live` | `/customer` |
| Restaurant | `biryani@demo.tomato.live` | `/restaurant` |
| Rider | `ravi@demo.tomato.live` | `/rider` |
| Admin | `admin@demo.tomato.live` | `/ops` |

The account menu switches between them. You can also create your own customer account at `/signup`. [`docs/demo-guide.md`](docs/demo-guide.md) is a five-minute tour.

## Results

The brief's scenario: 100 riders and 300 orders in 120 s (`pnpm simulate:eval`), on the production Docker images,
M1 MacBook Air, 24 December 2026.

| | |
| --- | --- |
| Orders created / paid / assigned / delivered | 300 / 300 / 300 / 300 |
| **Orders given to two riders** | **0** |
| **Riders over capacity** | **0** |
| Accepts after the 30 s deadline | 15 of 15 rejected |
| Duplicate accepts sent in parallel | 600, with 0 extra assignments |
| HTTP requests / errors | 25,340 / 0 |
| API latency p50 / p95 / p99 | 6.3 / 37 / 90 ms |
| Food ready to first offer, p99 | 0.1 s |

The same test against the live server on 26 December 2026, sent from a laptop in India to Sydney: 300 of 300 delivered,
0 orders given to two riders, 0 riders over capacity, 16 of 16 late accepts rejected, 23,591 requests with 0 errors.
Latency was p50 291 ms and p95 654 ms; a request that does nothing takes 270 ms over that distance.

Simulated riders move at 150 m/s so that every delivery fits into the run. [Raw output](reports/sim-eval-2026-12-24.txt),
and [runs at real speeds, with failures and over a longer time](docs/performance-results.md).

## Feature status

Checked on 26 December 2026: all 420 server tests pass, and 23 of the 24 browser tests. The other one needs a late order,
so it is skipped on a new database.

| Requirement | Status | Checked by |
| --- | --- | --- |
| M1 Sign-in, roles, validation, one error format | ✅ | `security.test.ts`, `sessions.test.ts` |
| M2 Order states, idempotent creation | ✅ | `state-machine.test.ts`, `lifecycle.test.ts`, 100 parallel creates in `races.test.ts` |
| M3 Rider locations, offline after 60 s | ✅ | `location.test.ts`, `lifecycle.test.ts`, `overload.test.ts` |
| M4 Dispatch, 30 s offers, no double assignment | ✅ | `races.test.ts`, `candidates.test.ts`, `accept-eligibility.test.ts`, `recovery.test.ts`, `dispatch-queue.test.ts` |
| M5 Live tracking and ETA | ✅ | `tracking.test.ts`, `tracking-reliability.test.ts`, `order-lifecycle.spec.ts` |
| M6 Signed payment webhook | ✅ | `signature.test.ts`, `security.test.ts`, `races.test.ts` |
| M7 AI support and delay reasons | 🟡 Works with rules. The language-model path is tested against a mock server, not a real model. | `support.test.ts`, `support-questions.test.ts`, `support-grounding.test.ts`, `delays.test.ts` |
| G1 Tests for dispatch races | ✅ | `races.test.ts` |
| G2 Simulator: 200 orders, 100 moving riders | ✅ | `pnpm simulate` |
| Bonus: two orders on one route | ✅ | `route-planner.test.ts`, `candidates.test.ts` |
| Bonus: surge-aware search | ✅ | `surge.test.ts` |
| Bonus: rate limiting | ✅ | `security.test.ts`, `limits.test.ts` |
| Extra: customers create their own account on the website | ✅ | `sign-up.spec.ts` |
| Extra: Google sign-in for customers | 🟡 Tested with a stand-in, not with a real Google account | `google.test.ts` |
| Public deployment | ✅ One AWS server in Sydney with HTTPS | `scripts/smoke-test.mjs` on the live link: 24 checks passed, 1 skipped (it needs the admin password). The same 10 rules, run directly in the live database, found 0 violations |

[CI](https://github.com/bharath2612006-web/tomato-live/actions) runs type checks, all server tests, builds, a simulation
on two APIs and two workers, the browser tests, and a smoke test of the Docker images.

## Screenshots

Taken from the running app with real data by [`capture-screenshots.mjs`](apps/web/e2e/capture-screenshots.mjs).

| Start page | Customer: restaurants |
| --- | --- |
| ![Start page: tilted map of Bengaluru with the demo restaurants, and a ticket that opens the four apps](docs/screenshots/home.png) | ![Customer home with food photos](docs/screenshots/customer-home.png) |
| **Customer: menu and order ticket** | **Customer: live tracking** |
| ![Menu with dish photos and the order printed as a kitchen ticket](docs/screenshots/customer-menu.png) | ![Customer tracking: live rider on the map, ETA, stages and order ticket](docs/screenshots/customer-tracking.png) |
| **Operations command center** | **Simulation lab** |
| ![Command center: orders by stage, live map of riders, routes and H3 demand zones, event feed](docs/screenshots/ops-command-center.png) | ![Simulation lab: scenario ticket, progress, orders over time, correctness checks](docs/screenshots/simulation-lab.png) |
| **Kitchen: tickets on the rail** | **System health** |
| ![Kitchen: new, preparing, need a rider, rider coming](docs/screenshots/kitchen.png) | ![System health: services, SQL correctness checks, traffic and rejected webhooks](docs/screenshots/system-health.png) |

| Rider: incoming offer (30 s, server deadline) | Rider: route and stops | Customer tracking (mobile) |
| --- | --- | --- |
| ![Rider offer with countdown](docs/screenshots/rider-offer.png) | ![Rider route with pickup and drop sequence](docs/screenshots/rider-route.png) | ![Mobile tracking](docs/screenshots/customer-tracking-mobile.png) |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Customer]:::c
    K[Kitchen]:::c
    R[Rider / evaluator]:::c
    O[Ops + sim lab]:::c
    P[Payment provider]:::c
  end
  subgraph API["API (Fastify)"]
    H[Routes: JWT · zod · rate limit]
    S[SSE gateway]
    W[Webhook: raw-body HMAC]
  end
  subgraph Worker["Worker"]
    RL[Outbox relay]
    DQ[Dispatch]
    EX[Offer expiry]
    SW[1 s sweeper]
  end
  PG[(PostgreSQL + PostGIS<br/>source of truth)]
  RD[(Redis<br/>BullMQ · pub/sub · streams)]
  C & K & R & O --> H
  P --> W
  H -->|state + outbox, one tx| PG
  W -->|payment + outbox, one tx| PG
  PG -->|poll| RL --> RD
  RD -->|wake-up| RL
  RD --> DQ & EX
  OS[(OSRM, optional<br/>road routes)] -.-> Worker
  DQ -->|row locks + guarded reservation| PG
  SW --> PG
  RD --> S --> C & K & R & O
classDef c fill:#fff,stroke:#d7322d
```

**One codebase, three processes:** API, worker, and sim runner. The HTTP request never
dispatches. Marking an order READY writes the status and an outbox event in one
transaction, and the worker takes it from there. The data model and the trade-offs are in
[`ARCHITECTURE.md`](ARCHITECTURE.md).

| Layer | Choice | Why |
| --- | --- | --- |
| API | Node 22, TypeScript (strict), Fastify 5, zod | Fast, raw-body access for HMAC, one validation style |
| Data | PostgreSQL 17 + PostGIS | Transactions, constraints and KNN spatial queries in one place |
| Async | Redis 7 + BullMQ | Delayed jobs (offer expiry), retries with backoff, failed-job visibility |
| Realtime | Server-Sent Events + Redis pub/sub + Streams | One-way tracking, works through proxies, `Last-Event-ID` replay |
| AI | OpenAI-compatible tool calling, with rules when no model is set | Every answer is written from tool results |
| Web | Next.js 16, React 19, Tailwind 4, [Astryx](https://www.npmjs.com/package/@astryxdesign/core) design system with a custom tomato theme, Motion, MapLibre, TanStack Query, Recharts | Real-time ops UI |
| Routing | Self-hosted OSRM on an OpenStreetMap extract (optional) | Real road distances and route shapes; a labelled estimate when it is off |

## How the hard parts work

**One order, one rider.** An order has at most one open offer and one active assignment; two partial unique indexes
enforce both. Every path locks the order row first ([concurrency](docs/concurrency.md)).

**Never over capacity.** An offer reserves a slot with `UPDATE riders SET load = load + 1 WHERE load < capacity …`.
Accepting keeps the slot; expiry, rejection, cancellation or delivery frees it exactly once. A `CHECK` constraint is the backstop.

**Late accepts.** The accept locks the order and the offer, then compares `expires_at` with the database clock, so time
spent waiting for the lock counts. Too late means `409 OFFER_EXPIRED`, even if the expiry job never ran, and the order
goes to the next rider.

**Location writes.** Pings that arrive together become one multi-row upsert into a table with one row per rider, on a
separate connection pool. "Offline after 60 s" is a condition in the search query, not a cleanup job. With 100,000 riders
the search takes about 10–17 ms ([scaling](docs/scalability.md)).

**Payments.** The signature covers the exact raw bytes, with a 5-minute window. The event id is stored in the same
transaction as its effects, so a replay gets `409` and changes nothing.

**Tracking.** Server-Sent Events, fed across processes by Redis. Status events are replayed in order after a reconnect.
The ETA has no number when it would be a guess ([details](docs/architecture.md#live-tracking)).

**AI support.** Read-only tools fetch the facts, each checking that the order belongs to the customer. A model, or rules
when no model is set, chooses the tools; the server writes the answer from their results. A made-up status can't reach a
customer. To use a model, set `LLM_PROVIDER=openai`, `LLM_API_KEY` and `LLM_MODEL`.

**Batching and surge.** [How riders are chosen](docs/dispatch-algorithm.md), including the second order on a route and
the wider search in busy zones.

## Run it

You need Node 22+, pnpm (`corepack enable`) and Docker.

```bash
cp .env.example .env   # local settings; turns on the evaluator endpoints and demo features
pnpm install
pnpm setup            # PostgreSQL+PostGIS and Redis in Docker, migrations, demo data
pnpm dev              # API http://localhost:4100 · web http://localhost:3200
```

Every setting is explained in [`.env.example`](.env.example). To run the production images instead (settings in
[`.env.docker`](.env.docker)):

```bash
docker compose --profile app up --build
```

Real road routes are optional and download an OpenStreetMap extract: `pnpm routing:setup && pnpm routing:up`.
Without them, distances are labelled as estimates. For a server, see [`docs/deployment.md`](docs/deployment.md).

## Evaluator hooks

Enabled with `ENABLE_EVAL_ENDPOINTS=true`; the webhook secret is `WEBHOOK_SECRET=whsec_aiopen_r2_test`.

```bash
curl -s -X POST localhost:4100/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":100,"restaurants":10,"customers":200,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

Sign a payment webhook:

```bash
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<id>","amount":<total>}}'
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac whsec_aiopen_r2_test | sed 's/^.* //')
curl -X POST localhost:4100/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -H 'content-type: application/json' --data-raw "$BODY"
```

Subscribe to tracking:

```bash
curl -N localhost:4100/api/orders/<id>/track -H "Authorization: Bearer <customer token>"
```

Every endpoint, payload, error code and assumption, plus a copy-paste lifecycle script, is in
[`docs/api-contract.md`](docs/api-contract.md).

## Tests

```bash
pnpm test                 # all server tests, on real PostgreSQL and Redis
pnpm test:concurrency     # only the races
pnpm test:e2e             # browser tests; the app must be running
pnpm simulate:eval        # 100 riders, 300 orders, 120 s, then SQL correctness checks
node scripts/smoke-test.mjs http://localhost:4100   # the evaluator's workflow against a running API
```

Tests create their own databases (`tomato_test*`) and refuse any other name. Load scenarios, several instances and
overload runs: [`docs/performance-results.md`](docs/performance-results.md).

## Documentation

| | |
| --- | --- |
| [**ARCHITECTURE**](ARCHITECTURE.md) | Start here: system diagram, data model, trade-offs |
| [architecture details](docs/architecture.md) | Processes, event flow, sequence diagrams, delivery guarantees |
| [concurrency](docs/concurrency.md) | Invariants, lock order, the acceptance transaction, every race |
| [dispatch-algorithm](docs/dispatch-algorithm.md) | Nearest-rider selection, expiry, surge, batching |
| [database-design](docs/database-design.md) | ER diagram, constraints, indexes, state machine |
| [api-contract](docs/api-contract.md) | Every endpoint, error codes, assumptions, curl |
| [performance-results](docs/performance-results.md) | Measured numbers, query plans, how to reproduce |
| [scalability](docs/scalability.md) | 10k / 100k riders, 500k orders/day |
| [security](docs/security.md) | Auth, webhook, rate limits, eval-hook implications |
| [deployment](docs/deployment.md) | Production requirements and environment |

## AI usage log

I built this project with the help of [Claude Code](https://claude.com/claude-code). I used it throughout: for the code,
tests, documentation and interface.

| Date (IST) | Model | What it helped with |
| --- | --- | --- |
| 21 Dec | Claude Opus 5.5 | Backend, worker, tests, simulator, first web app, first audit |
| 22 Dec | Claude Opus 5.5 | Simulator and kitchen fixes, screenshots |
| 23 Dec | Claude Opus 5.6 | Road routes, sessions, overload handling, several instances, new interface, `ARCHITECTURE.md` |
| 24 Dec | Claude Opus 5.6 | Stricter support checks, stuck orders, late payments, Google sign-in, second audit, load scenarios, CI |
| 26 Dec | Claude Opus 5.6 | Support answers for more kinds of question, on-time accepts, placement of test actors, shorter README, deployment, riders that keep moving in a background tab, shortest routes, dispatch after a database outage, stopping a simulation at once, arrival times that keep up with fast riders, a sign-up form |

Other tools: Watermelon UI (first interface, since replaced) and Astryx (current interface).

**My part:** I set the requirements and constraints, chose the design system, rejected the first design as flat and
generic, had the listed limitations fixed, and decided what was published.

**How the code was checked:** tests on real PostgreSQL and Redis, a probe written only from the brief
(`scripts/blackbox-probe.mjs`), load runs with database checks, and browser tests. Some of the mistakes they found, all fixed:

- Clients could set their own order prices on any deployment.
- A forged `X-Forwarded-For` header got around the per-IP rate limits.
- An order near 20 unsuitable riders never reached the suitable one behind them.
- A rider who had gone offline could still accept an offer; the first fix then also refused some on-time accepts.
- Orders that never found a rider were retried forever.
- An order whose dispatch job failed five times in a row, as in a database outage of 8 seconds or more, was never offered to a rider again.
- PostgreSQL `NOTIFY` made commits wait for each other under load, so a Redis message replaced it.
- Support answered "my food is cold" with the payment status.
- After a sudden change of position, such as switching to GPS, the rider app sent an impossible speed and the API refused its reports.

## Known limitations

- Refunds are only recorded, because the payment provider is a mock.
- Support answers are fixed sentences filled in from the order's data, in English. Without a model, it knows orders, menus and common questions about the service, and says so when asked about anything else.
- A simulated rider moves only while a page of the app is open in that rider's browser. With every tab closed, the rider goes offline, as a phone without signal would.
- After pickup, an order stays with a rider who goes silent. Operations sees the delay and has to act.
- Travel times assume 22 km/h on average; there is no live traffic. The nearest rider is chosen by straight-line distance.
- Several instances were tested on one laptop only, not on separate machines.
- Under heavy overload the API answers some reads with `503` and `Retry-After`, so that writes get through.
- With `ENABLE_EVAL_ENDPOINTS=true` and the public webhook secret, anyone who can reach the API can create test actors and
  pay orders. Use isolated data ([security](docs/security.md)).

## Data and licences

Map tiles: OpenFreeMap, © OpenMapTiles. Map and road data © OpenStreetMap contributors, available
under the [Open Database License](https://opendatacommons.org/licenses/odbl/). The road extract is
downloaded by `pnpm routing:setup` and is not stored in this repository.

Food photos come from Wikimedia Commons (CC0, CC BY, CC BY-SA); authors, licences and sources are in
[`CREDITS.md`](apps/web/public/food/CREDITS.md). The typeface is Anek Latin (SIL OFL 1.1).
