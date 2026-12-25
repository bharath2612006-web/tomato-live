# Tomato Live

**Order dispatch and live tracking backend for food delivery**, with a full operations,
customer, kitchen and rider frontend to demonstrate it.

When food is READY, the nearest free rider gets a 30-second offer within a fraction of a
second. No order ever goes to two riders, and no rider ever carries more than their
capacity, because the **database refuses it**. Customers watch their rider move live with an
ETA that won't invent numbers.

> Not deployed publicly yet. Every number in this README was measured. See
> [`docs/performance-results.md`](docs/performance-results.md).

## Results (evaluator scenario: 100 riders, 300 orders in 120 s)

Production Docker images on an M1 MacBook Air, 24 December 2026 (`pnpm simulate:eval`):

| | |
| --- | --- |
| Orders created / paid / assigned / delivered | 300 / 300 / 300 / 300 |
| **Double assignments** | **0** |
| **Capacity violations** | **0** (max held by one rider: 2 of 2) |
| Accepts after the 30 s deadline | 15/15 rejected |
| Duplicate parallel accepts | 600 sent, 0 extra assignments |
| HTTP requests / errors / 429s | 25,340 / 0 / 0 |
| API latency p50 / p95 / p99 | 6.3 / 37 / 90 ms |
| READY → first offer p50 / p95 / p99 | under 0.05 / under 0.05 / 0.1 s |
| Server invariant checks (10 SQL queries) | all zero |

Simulated riders move at 150 m/s so that every delivery fits into the run. That also frees capacity
faster than real riders would. Raw output: [`reports/sim-eval-2026-12-24.txt`](reports/sim-eval-2026-12-24.txt).
Runs at real speeds, with failures and over a longer time: [`docs/performance-results.md`](docs/performance-results.md).

## Feature status

Checked on 2026-12-24: 393 of 393 server tests and all 15 browser tests pass. The browser test of the delays page skips itself while no order is late, so on a new database run it again a few minutes later.

| Requirement | Status | Checked by |
| --- | --- | --- |
| M1 Sign-in, roles, validation, one error format | ✅ Working | `security.test.ts`, `sessions.test.ts` |
| Extra: Google sign-in and sign-up for customers | 🟡 Built and tested with a stand-in that signs tokens the way Google does. Not yet tried with a real Google account. | `google.test.ts`, `google.spec.ts` |
| M2 Order states, idempotent creation | ✅ Working | `state-machine.test.ts`, `lifecycle.test.ts`, 100 parallel creates in `races.test.ts` |
| M3 Rider locations, offline after 60 s | ✅ Working | `location.test.ts`, `lifecycle.test.ts`, `overload.test.ts` |
| M4 Dispatch, 30 s offers, no double assignment | ✅ Working | `races.test.ts`, `candidates.test.ts`, `accept-eligibility.test.ts`, `cancellation.test.ts`, `recovery.test.ts`, `pnpm simulate:eval` |
| M5 Live tracking and ETA | ✅ Working | `tracking.test.ts`, `tracking-reliability.test.ts`, `hub.test.ts`, `routing.test.ts`, `order-lifecycle.spec.ts`, `workflows.spec.ts` |
| M6 Signed payment webhook | ✅ Working | `signature.test.ts`, `security.test.ts`, `races.test.ts` |
| M7 AI support and delay reasons | 🟡 Working with rule-based answers. The model path is tested only against a mock server, not a real model. | `support.test.ts`, `support-grounding.test.ts`, `grounding.test.ts`, `delays.test.ts` |
| G1 Tests for dispatch races | ✅ Working | `races.test.ts` (14 tests) |
| G2 Simulator: 200 orders, 100 moving riders | ✅ Working | `pnpm simulate` |
| Bonus: two orders on one route | ✅ Working | `planning.test.ts`, `route-planner.test.ts`, `candidates.test.ts` |
| Bonus: surge-aware search radius | ✅ Working | `planning.test.ts`, `surge.test.ts` |
| Bonus: rate limiting | ✅ Working | `security.test.ts`, `limits.test.ts` |
| Public deployment | ⬜ Not done yet | |
| CI on GitHub | ✅ Passing since 2026-12-23, for the published commits. The simulation, browser and Docker jobs are new and have only been run by hand so far. | [Workflow runs](https://github.com/bharath2612006-web/tomato-live/actions) |

## Screenshots

Captured from the running app with real data, no mocks, by
[`apps/web/e2e/capture-screenshots.mjs`](apps/web/e2e/capture-screenshots.mjs). A demo customer
orders and pays through the signed mock webhook, the kitchen accepts it and marks it ready,
the dispatch worker offers it to the nearest rider, and a live simulation fills the ops views.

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

The look is described in [`apps/web/DESIGN.md`](apps/web/DESIGN.md). Food photos come from Wikimedia Commons under
CC0, CC BY and CC BY-SA; authors, licences and sources are in
[`apps/web/public/food/CREDITS.md`](apps/web/public/food/CREDITS.md). The typeface is Anek Latin (SIL OFL 1.1).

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
| AI | OpenAI-compatible tool calling, plus a deterministic fallback | Grounded answers only, from ownership-checked tools |
| Web | Next.js 16, React 19, Tailwind 4, [Astryx](https://www.npmjs.com/package/@astryxdesign/core) design system with a custom tomato theme, Motion, MapLibre, TanStack Query, Recharts | Real-time ops UI |
| Routing | Self-hosted OSRM on an OpenStreetMap extract (optional) | Real road distances and route shapes; a labelled estimate when it is off |
| Tests | Vitest (unit, integration, concurrency on real PG/Redis), Playwright e2e, simulator | |

## How the hard parts work

**No double assignment.** Offers are sequential, and a partial unique index allows only
one PENDING offer per order. A second partial unique index allows only one ACTIVE
assignment per order. Every path locks the **order row first**. See [`docs/concurrency.md`](docs/concurrency.md).

**Never over capacity.** Creating an offer reserves a slot:
`UPDATE riders SET load = load + 1 WHERE load < capacity AND online AND fresh`. Acceptance
converts the reservation, and expiry, rejection, cancellation or delivery releases it exactly
once (guarded `RETURNING`). `CHECK (load BETWEEN 0 AND capacity)` is the backstop.

**Late accepts.** The accept transaction locks the order and the offer, then compares
`expires_at` with `clock_timestamp()`, so time spent waiting for the lock counts. A late
accept gets `409 OFFER_EXPIRED` even if the expiry job never ran, and the order moves to the
next nearest rider. The same transaction checks that the rider is still available: one who switched offline or
whose location is more than 60 s old gets `409 RIDER_NOT_AVAILABLE`.

**Location writes.** Pings that arrive together are written as one multi-row upsert into a
single-row-per-rider table with a GiST index, on their own small connection pool. Out-of-order fixes refresh liveness without moving the rider, and a phone that
keeps repeating one old position stops getting orders after 60 s. "Offline after 60 s"
is a predicate in the query, not a cleanup job. At 100k riders, the KNN query takes about
10–17 ms ([details](docs/performance-results.md#nearest-rider-query-at-100000-riders)).
The path to larger scale is in [`docs/scalability.md`](docs/scalability.md).

**Payments.** HMAC-SHA256 over the exact raw bytes, constant-time compare, ±5 min
timestamp window. The event id is claimed in the same transaction as the side effects, so
a replay gets 409 with no effect, and an amount mismatch doesn't burn the event id. A payment
that arrives after the order was cancelled is recorded as refunded.

**Tracking and ETA.** Events: `snapshot`, `order_status`, `rider_assigned`, `rider_location`,
`rider_unassigned`, `eta_updated`, `order_delivered`, `heartbeat`. The ETA is stage-aware (prep, finding a rider,
to the restaurant, to the customer, batched stops), smoothed, based on the road route when
OSRM is running (`basis: road_route`) or a labelled estimate (`estimated_road_distance`), and returns **no number** when
it would be a guess (before kitchen acceptance, or when the rider has been silent for more
than 60 s).

Every status event reaches a customer once and in order, also after a reconnect or when a rider goes silent
([how](docs/architecture.md#live-tracking)).

**Lost events.** An event that can't be published is retried, then kept as failed until an administrator sends it
again from the System page. Later events of the same order wait for it, so customers never see them out of order.

**Orders nobody can take.** After 15 minutes without a rider (`DISPATCH_GIVE_UP_MINUTES`), an order is cancelled and
refunded. An order whose rider goes silent before pickup is taken back after 3 minutes and offered again.

**Sign-in.** 15-minute access tokens, renewed silently with a rotating refresh token in an
HttpOnly cookie. A replayed refresh token ends the whole session.
Customers can also use Google: the API verifies the ID token against Google's public keys, and the first
sign-in creates the account. An email that already has a password account is connected only after that password
is entered once. Off until `GOOGLE_CLIENT_ID` is set ([setup](docs/deployment.md#google-sign-in-optional)).

**Several instances.** The API and worker run as many copies as you like. One worker relays
events at a time, and another takes over when it dies. Tested on one machine with two of
each, including killing one of each mid-run ([results](docs/performance-results.md#several-instances-on-one-machine)).

**AI support.** The model only sees results from 10 read-only tools, each of which enforces
ownership with the server-side identity, and all of which are about the same order. It decides which tools answer
the question; the server writes the answer from their results, so nothing the model makes up can reach a customer.
One answer may take 12 seconds in total. Without a model, or when it fails, rules choose the tools and the answer is
labelled `deterministic`. To use a model, set `LLM_PROVIDER=openai`, `LLM_API_KEY` and `LLM_MODEL`
(`LLM_BASE_URL` for any other OpenAI-compatible service).

**Bonus features.**
- **Batching:** two orders on one route, checked for pickup gap, detour and added delay. Riders for whom it fits come first.
- **Surge-aware radius:** per H3 zone, explained on every offer.
- **Redis rate limiting:** per actor, so 100 riders behind one IP are never throttled. While Redis is away, each process counts for itself.

See [`docs/dispatch-algorithm.md`](docs/dispatch-algorithm.md).

## Run it

Prerequisites: Node 22+, pnpm (the version pinned in `packageManager`, via `corepack enable`), and Docker.

```bash
cp .env.example .env   # local settings; turns on the evaluator endpoints and demo features
pnpm install
pnpm setup            # PostgreSQL+PostGIS and Redis in Docker, migrations, demo data
pnpm dev              # API http://localhost:4100 · web http://localhost:3200
```

Every setting is listed in [`.env.example`](.env.example).

Road routes (optional; downloads an OpenStreetMap road extract and the OSRM image, then builds a
routing graph). Without this step the app works and labels distances as estimates:

```bash
pnpm routing:setup && pnpm routing:up
```

Or run everything in containers (production images):

```bash
docker compose --profile app up --build
```

This uses [`.env.docker`](.env.docker) instead of `.env`.

| | |
| --- | --- |
| Web | http://localhost:3200 |
| API | http://localhost:4100 |
| Swagger | http://localhost:4100/docs |
| Health | http://localhost:4100/health · `/health/ready` · `/metrics` |

**Test logins** (password `Tomato@123`). The seed step creates them, and the account menu in the web app
switches between them. If `ADMIN_PASSWORD` is set before seeding, the admin account uses that password instead.

| Role | Account | Page |
| --- | --- | --- |
| Admin | `admin@demo.tomato.live` | `/ops` |
| Restaurant | `biryani@demo.tomato.live` | `/restaurant` |
| Rider | `ravi@demo.tomato.live` | `/rider` |
| Customer | `asha@demo.tomato.live` | `/customer` |

The full walkthrough is in [`docs/demo-guide.md`](docs/demo-guide.md).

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
pnpm test:unit            # state machine, signatures, ETA, batching, surge, delay classification, grounding
pnpm test:integration     # real PostgreSQL + Redis through HTTP: auth, lifecycle, payments, SSE, support, rate limits
pnpm test:concurrency     # races: idempotency x100, duplicate dispatch, accept vs expiry/cancel/offline, every way to cancel, ...
pnpm test:e2e             # Playwright, 15 tests: order journey, cancellation, offers, shared trip, silent rider, kitchen, sessions, Google, operations
pnpm simulate:eval        # 100 riders / 300 orders / 120 s with correctness checks
scripts/load-tests/multi-instance.sh checks     # 2 API + 2 workers: 15 cross-instance checks (also: eval, failover, down)
scripts/load-tests/overload.sh                  # CPU-starved containers, 15x the ping rate
node scripts/blackbox-probe.mjs   # contract tolerance probe written only from the brief
node scripts/smoke-test.mjs http://localhost:4100   # a running deployment: the evaluator's workflow in 25 steps
pnpm bench dinner --replicas 2    # a scenario on its own throw-away stack, measured from the inside
```

Tests recreate their own databases (`tomato_test*`) and refuse any other name, so they can't touch the one in `.env`. `pnpm bench` starts its own PostgreSQL and
Redis containers. Its scenarios: normal, lunch, dinner, too few riders, silent riders, slow accepts, failed payments,
cancellations, a burst, many viewers, a worker crash, a Redis outage and a soak run
([results](docs/performance-results.md)).

CI (`.github/workflows/ci.yml`) runs type checks, all server tests, builds, a simulation on two APIs and two workers, the browser
tests, and the smoke test against the Docker images.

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

This project was built with [Claude Code](https://claude.com/claude-code). Claude wrote the code, tests and
documentation, following the brief and written instructions. The instruction files are not part of this
repository.

| Date (IST) | Model | Work |
| --- | --- | --- |
| 21 Dec | Claude Opus 5.5 | Backend, worker, tests, simulator, first web app, backend audit, first interface review |
| 22 Dec | Claude Opus 5.5 | Simulator and kitchen fixes, updated screenshots |
| 23 Dec | Claude Opus 5.6 | Road routes, refresh sessions, overload handling, several instances, new interface, `ARCHITECTURE.md` and this log |
| 24 Dec | Claude Opus 5.6 | Stricter support checks, giving up on and reassigning stuck orders, more order formats, late-payment refunds, complete API errors in `/docs`, Google sign-in |
| 24 Dec | Claude Opus 5.6 | Second backend audit and hardening: availability check on accept, rider search beyond 20 candidates, route planning for any capacity, event order and recovery, validation, limits, startup checks, history indexes, load scenarios, smoke test, CI |

**Other tools:** Watermelon UI (first interface, since replaced) and the Astryx plugin (current interface).

**Human direction:** set the requirements and constraints, chose the design system, asked for the
listed limitations to be fixed, rejected the first Astryx design as flat and generic, and approved
the road-routing downloads.

**How the generated code was checked:** tests against real PostgreSQL and Redis, a probe written only from the
brief (`scripts/blackbox-probe.mjs`), load runs with database checks, and browser tests. Mistakes these
checks and reviews found, now fixed:

- Clients could set their own order prices on any deployment. This now works only in evaluation mode.
- A forged `X-Forwarded-For` header could get around the per-IP rate limits.
- PostgreSQL `NOTIFY` made commits wait for each other under load, so a Redis message replaced it.
- Simulated riders accepted real orders and then disappeared.
- Dragging a kitchen ticket by its button also pressed the button.
- The support checks let through a wrong "the kitchen is preparing it" and invented causes such as traffic.
- Orders that never found a rider were retried forever, and a rider who vanished after accepting kept the order.
- A delivery place sent under an unexpected name was silently ignored.
- Tracking streams opened in the first moments after the API started could stay silent.
- A rider who had gone offline could still accept an offer they were holding.
- An order near 20 unsuitable riders never reached the suitable one behind them.
- An empty string, `null` or `true` as a coordinate was read as a number.
- One event that could not be published was dropped after ten attempts, and later events overtook it.
- A database connection that broke at the wrong moment stopped the whole process.

## Known limitations

- Refunds are only recorded, because the payment provider is a mock.
- After pickup, an order stays with a rider who goes silent. Operations sees it as a delay and has to act.
- Support answers are fixed sentences filled in from the order's data, in English. They are always true to the data, but not a free conversation.
- Road routes need the optional OSRM service. When it is off or slow (400 ms limit), distances
  fall back to straight line × 1.5, and the app labels them as estimates. The measured
  median ratio on the Bengaluru extract is 1.54.
- Travel time assumes an average of 22 km/h. There is no live traffic data. The nearest rider is
  chosen by straight-line distance, so dispatch never waits for the routing service.
- Several instances were tested on one laptop only, not on separate machines. There, a second
  instance adds failover but not speed, because all copies share the same CPU.
- Under heavy overload the API answers some reads with `503` and `Retry-After` so that writes
  get through. In the overload test of 23 December, just under half of the offer polls were turned away this way. Reads have since been given 0.5 s to wait before that happens; the test was not repeated.
- The real LLM path has been tested only against a mock OpenAI-compatible server. Without
  `LLM_API_KEY`, support runs in a clearly labelled deterministic mode.
- With `ENABLE_EVAL_ENDPOINTS=true` and the public webhook secret, anyone who can reach the
  API can create test actors and pay orders. Use isolated data ([`docs/security.md`](docs/security.md)).

## Data and licences

Map tiles: OpenFreeMap, © OpenMapTiles. Map and road data © OpenStreetMap contributors, available
under the [Open Database License](https://opendatacommons.org/licenses/odbl/). The road extract is
downloaded by `pnpm routing:setup` and is not stored in this repository.
