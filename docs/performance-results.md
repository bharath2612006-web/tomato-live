# Performance results

All numbers below were **measured**, not estimated, on one laptop. Re-run the commands to
reproduce them.

## Environment

| | |
| --- | --- |
| Machine | MacBook Air (M1, 8 cores, 8 GB RAM), macOS |
| Stack | `docker compose --profile app up --build`: the production images (Node 22, esbuild bundles) for API, worker and sim runner; PostgreSQL 17.12 + PostGIS 3.5.4 (`jit=off`); Redis 7 |
| Load generator | `pnpm simulate:eval` on the same machine (it competes for CPU with the stack) |
| Date | 2026-12-23, unless a section says otherwise |

## Benchmarks of 24 December 2026

`pnpm bench <scenario>` starts its own PostgreSQL and Redis containers and its own API and worker, runs the
simulator against them, and removes everything afterwards. It measures from two sides:

- **The server:** time from READY to the first offer and to the assignment, from the timestamps in the database, plus
  outbox and queue delay, connections, Redis, event loops, memory, and the ten invariant checks.
- **The client:** response times and event delivery as the simulator sees them, including its own delays.

| | |
| --- | --- |
| Build | commit `3794677` ("before"), and the version with all fixes of 24 December ("after") |
| Machine | MacBook Air (Apple M1, 8 cores, 8 GB), macOS, Node 25.9; other programs were running |
| Setup | one API and one worker process, PostgreSQL and Redis in Docker, simulator on the same machine, no road routing |
| Reports | `reports/bench-*.json`, written by each run and not committed |

### Evaluation scenario, before and after

`pnpm bench eval`: 100 riders with capacity 2, 300 orders in 120 s, pings every 5 s, riders at 150 m/s (accelerated),
duplicate and late accepts sent on purpose. Old and new build alternated.

| | before (run 1) | before (run 2) | after (run 1) | after (run 2) |
| --- | --- | --- | --- | --- |
| Created / assigned / delivered | 300 / 300 / 300 | 300 / 300 / 300 | 300 / 300 / 300 | 300 / 300 / 300 |
| Double assignments / over capacity / duplicate orders | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |
| Late accepts rejected | 18 of 18 | 29 of 29 | 15 of 15 | 17 of 17 |
| Requests / failed / 429 | 22,566 / 6 / 0 | 21,578 / 51 / 0 | 21,242 / 0 / 0 | 21,656 / 0 / 0 |
| Requests per second | 111.7 | 108.4 | 115.4 | 113.4 |
| API p50 / p95 / p99 (ms) | 5.4 / 133 / 588 | 8 / 554 / 2774 | 8.9 / 187 / 557 | 6.6 / 65 / 393 |
| Location ping p50 / p95 / p99 (ms) | 9.5 / 117 / 265 | 20.7 / 973 / 4617 | 12.9 / 166 / 587 | 9.2 / 155 / 475 |
| READY → first offer p50 / p95 / p99 (ms) | 31.9 / 292 / 1,155 | 48.4 / 2,698 / 7,128 | 49.3 / 443 / 1,348 | 29 / 383 / 1,145 |
| READY → assigned p50 / p95 / p99 (s) | 1.7 / 31.3 / 32.6 | 2.0 / 32.7 / 36.4 | 1.6 / 31.4 / 33.1 | 1.6 / 31.2 / 32.6 |
| Outbox lag p50 / p95 / p99 (ms) | 15.6 / 123 / 413 | 34.4 / 1,293 / 3,978 | 19.7 / 236 / 673 | 12.9 / 140 / 847 |
| Offers accepted / expired / rejected | 300 / 18 / 8 | 300 / 29 / 9 | 300 / 15 / 7 | 300 / 17 / 5 |
| Second orders on a compatible route | 188 | 188 | 191 | 189 |
| Violations in 10 invariant checks | 0 | 0 | 0 | 0 |
| Events left unpublished / failed | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

**The guarantees held in all four runs, and the failed requests are gone.** The old build had 57. The
reports keep the first 20 of each run: all 26 of those were reads answered with 503 while many riders polled at once
(25 offer polls, 1 route). Reads now wait briefly instead.

**Response times did not change measurably.** They depend more on what else the laptop was doing than on the build: the
load average reached 13 during the old build's second run, and 9 during the new build's first. The processor time is
steadier. In the second pair, for about 21,600 requests each, the API used 29.2 s before and 28.7 s after, and the worker
12.4 s and 12.1 s. That includes a rate-limit check in Redis on offer polls and order reads, which the old build did not have.

The 31 s tail of READY → assigned comes from riders who ignore an offer on purpose: the order waits out their 30 s.

### The same scenario on the production images

`docker compose --profile app --profile routing up`, then `pnpm simulate:eval`: the setup of the headline run of
23 December, with road routing on. Raw output: `reports/sim-eval-final.txt` and `reports/sim-eval-2026-12-24.txt`.

| | 23 December | 24 December |
| --- | --- | --- |
| Created / assigned / delivered | 300 / 300 / 300 | 300 / 300 / 300 |
| Double assignments / over capacity | 0 / 0 | 0 / 0 |
| Late accepts rejected | 25 of 25 | 15 of 15 |
| Duplicate parallel accepts → extra assignments | 600 → 0 | 600 → 0 |
| Requests / failed / 429 | 25,785 / 0 / 0 | 25,340 / 0 / 0 |
| Requests per second | 107.4 | 105.6 |
| API p50 / p95 / p99 (ms) | 6.5 / 45 / 99 | 6.3 / 37 / 90 |
| Location ping p95 (ms) | 88 | 54 |
| READY → first offer p50 / p95 / p99 (s) | 0 / 0.1 / 0.2 | 0 / 0 / 0.1 |
| READY → assigned p50 / p95 / p99 (s) | 1.6 / 31.6 / 33.1 | 1.5 / 3.0 / 32.4 |
| Second orders on one route | 190 | 189 |

The p95 of READY → assigned fell because fewer riders happened to ignore an offer (15 instead of 25): it jumps from 3 s to
31 s when more than one order in twenty has to wait out the 30 s. It isn't an improvement of the build.

### Realistic speeds

Riders move at 20–40 km/h and every order has a customer watching its live stream.

| Scenario | Riders, orders, time | Assigned / delivered / cancelled | API p50 / p95 / p99 (ms) | Status change at the customer p50 / p95 / p99 (ms) | Requests / failed |
| --- | --- | --- | --- | --- | --- |
| Normal demand | 40, 50, 90 s | 50 / 50 / 0 | 4.3 / 26 / 75 | 20 / 107 / 306 | 22,951 / 0 |
| Lunch peak | 70, 120, 90 s | 120 / 120 / 0 | 4.4 / 29 / 78 | 17 / 75 / 262 | 36,221 / 0 |
| Dinner peak | 80, 160, 120 s | 158 / 156 / 3 | 4.7 / 26 / 71 | 17 / 67 / 188 | 43,428 / 0 |
| Rider shortage | 10, 50, 60 s | 50 / 32 / 0 | 6.2 / 40 / 122 | 18 / 69 / 262 | 2,309 / 0 |
| 600 live connections | 50, 60, 60 s | 60 / 60 / 0 | 4.3 / 31 / 73 | 20 / 135 / 267 | 26,327 / 0 |
| Rider silence | 40, 50, 90 s | 50 / 50 / 0 | 5.3 / 22 / 46 | 18 / 45 / 88 | 14,639 / 21 |
| Cancellation | 30, 60, 60 s | 44 / 40 / 19 | 5.6 / 23 / 50 | 17 / 41 / 59 | 11,673 / 17 |
| Payment failure | 25, 40, 60 s | 24 / 23 / 16 | 5.6 / 24 / 50 | 16 / 47 / 54 | 10,101 / 16 |
| Late acceptance | 40, 40, 60 s | 40 / 39 / 0 | 5.6 / 22 / 49 | 16 / 49 / 82 | 16,065 / 40 |
| 20 orders at once, each sent 5 times | 70, 100, 60 s | 100 / 95 / 0 | 5.8 / 28 / 107 | 15 / 43 / 54 | 26,442 / 70 |

The first five ran together against one stack, and so did the last five, each in a city of its own.

- **0 double assignments, 0 riders over capacity, 0 duplicate orders** in both groups, and all 10 invariant checks were zero.
- READY → first offer, when a rider was free: 22 / 88 / 158 ms (p50 / p95 / p99) in the first group, 20 / 41 / 62 ms in the second.
- Orders not delivered were still on their way when the run ended, 7 minutes after the last order. In the shortage, 10 riders
  with 20 slots faced 50 orders: 30 of them had to wait (median 3.9 minutes), and all 50 were assigned.
- Second orders: 241 on a compatible route, 4 on a rider's last free slot because nobody else was in range.
- Payments: 65 of 65 forged, old, changed or repeated webhooks were refused. 14 of 14 late accepts were refused.
- **The second group ran before the last fix of the read limit** (see below). The failed requests recorded there are offer
  polls that got a 503. Each report lists only its first 20 errors.
- The second group was also run while other programs kept the machine busy: still correct in every check, but with API p99
  near 3 s and 2,081 failed requests. Latencies here describe an otherwise idle laptop.

### Failures during a run

Both ran at the same time against one stack, 50 orders each: the only worker was killed for 10 s, and Redis was
stopped for 10 s (`pnpm bench worker-restart,redis-outage`).

- 100 of 100 orders were assigned and delivered, with 0 failed requests (the client retries, as an app would) and
  0 violations.
- Up to 65 events waited in the outbox during the outage, the oldest for 9.9 s. None was lost or left over.
- Eight customer streams reconnected and caught up. All 100 were told about the delivery, and no status went backwards.
- For orders that became READY during the outage, the first offer took up to 10.9 s. The median was 35 ms.

### Sustained load

`pnpm bench soak --rate 1 --minutes 10`: one order per second for 10 minutes, 200 riders at 20–40 km/h, one live connection
per order. That is 1.7 times the average of 50,000 orders a day (0.58 per second). The run took 17 minutes, including the
last deliveries.

| | |
| --- | --- |
| Created / assigned / delivered | 600 / 600 / 591 (9 still on their way when the run ended) |
| Double assignments / over capacity / duplicate orders | 0 / 0 / 0, and 0 in all 10 invariant checks |
| Requests / failed / 429 | 200,576 / 0 / 0 (193 per second) |
| API p50 / p95 / p99 | 4.6 / 26 / 177 ms |
| Location ping p50 / p95 / p99 | 6.4 / 29 / 184 ms |
| READY → first offer p50 / p95 / p99 | 23 / 65 / 219 ms |
| Status change at the customer p50 / p95 / p99 | 16 / 57 / 186 ms |
| Outbox | at most 2 events waiting, the oldest for 0.1 s; none left or failed |
| Second orders on a compatible route | 413 |
| Database | at most 43 connections; no request had to wait for one |
| Highest memory of the API / worker | 228 / 124 MB |

This says nothing about a slow memory leak: macOS compresses the memory of idle programs, so the values at the start and end
can't be compared. A run of several hours on a server would show it.

### Queries on a large history

200,000 finished orders, 5,000 riders, 521 MB, in a throw-away database. Pages and jobs that run all the time read
the whole history before migration 008 and four rewritten queries:

| Query | Runs | Before | After |
| --- | --- | --- | --- |
| Dispatch delay per zone | every 5 s | 171 ms | 9.2 ms |
| New orders per zone | every 5 s | 8.5 ms | 0.4 ms |
| `GET /api/ops/overview` | every few seconds per open page | 232 ms | 176 ms |
| `GET /api/ops/riders/:id` | on demand | 102 ms | 6 ms |
| `GET /api/riders/:id` | rider app | 113 ms | 9 ms |
| `GET /api/orders?limit=5` | customer app | 419 ms | 49 ms |
| `GET /api/ops/outbox/failed` | on demand | 22 ms | 3 ms |

Building the four indexes took about 0.3 s. The invariant checks still read whole tables, on purpose: they run on demand.

### Two improvements that came out of these runs

- **Read shedding was too eager.** 200 riders who poll in the same instant fill the connection queue for a few
  milliseconds, and the API answered 503 at once: 127 failed polls in 40 s. Reads now wait up to 0.5 s for the queue to
  drain: 31 and 0 failed polls in two runs of the same load.
- **A lost wake-up cost up to 5 s.** If the message that wakes an idle worker is lost, BullMQ looks for itself after
  5 s. A job then waited 4.6 s; with a 1 s check it waited 0.6 s.

## Evaluator scenario of 23 December 2026: 100 riders, 300 orders in 120 s

Command: `pnpm simulate:eval` (preset `eval`, seed 42) against the final build on 2026-12-23
(05:26–05:30 IST), one API and one worker, road routing on.
Raw output: `reports/sim-eval-final.txt`.

Configuration:
- 100 riders with capacity 2, 10 restaurants, 200 customers around Bengaluru (12.9716, 77.5946), 3 km spread.
- Riders ping every 5 s. Movement is accelerated (150 m/s along the road path) so that deliveries
  finish inside the run.
- Every order goes through a signed webhook, then the restaurant accepts and marks it ready
  after 3–8 s, then async dispatch.
- Riders accept 95 % of offers, reject 2 %, and ignore the rest (so those offers time out).
- Probes: every rider replays an accept in parallel (the duplicate-accept probe), and every
  timed-out offer is accepted again after expiry (the late-accept probe).

```
orders created                                 300
payments verified                              300
orders READY (eligible for dispatch)           300
orders assigned                                300
orders delivered                               300
still waiting for capacity                     0
offers seen / accepted / ignored / rejected    330 / 300 / 25 / 5
late accepts rejected                          25/25
duplicate parallel accepts -> extra successes  600 -> 0
DOUBLE ASSIGNMENTS                             0
CAPACITY VIOLATIONS                            0
max orders held by one rider                   2
batched assignments                            190
location pings (errors)                        4797 (0)
HTTP requests / 5xx+network errors / 429       25785 / 0 / 0
API latency p50/p95/p99 ms                     6.5 / 45 / 99.1
location ping p95 ms                           88.2
READY->first offer s p50/p95/p99               0 / 0.1 / 0.2
READY->assigned s p50/p95/p99                  1.6 / 31.6 / 33.1
throughput req/s                               107.4
server invariants                              ALL ZERO
CORRECTNESS: PASS
```

The tail of READY → assigned comes from the riders who ignore an offer: the order waits out
their 30 s before the next rider gets it.

### When riders are full

An earlier run (2026-12-21, `reports/sim-eval-run2-docker.txt`) moved riders at 45 m/s, so slots
freed more slowly and 63 orders had to queue. It shows how waiting for capacity looks
(`scripts/load-tests/ready-to-offer.sql`):

```
       segment       | orders | p50_s | p95_s | p99_s | max_s
---------------------+--------+-------+-------+-------+-------
 capacity available  |    237 |  0.02 |  0.05 |  0.08 |  0.19
 waited for capacity |     63 | 11.81 | 46.56 | 52.62 | 54.89
```

**In that run, when an eligible rider existed, the first offer went out within 0.2 s.** The
long tail is queueing behind exhausted capacity, and it drains as deliveries complete.

### Earlier run (dev processes, before the JIT/ETA/trust-proxy changes)

`reports/sim-eval-run1.txt`, same preset, run against `pnpm dev` (tsx):

- 300/300 assigned, 0 double assignments, 0 capacity violations, 23/23 late accepts rejected.
- API p50/p95/p99 4.7 / 23 / 64.6 ms; 21,631 requests; 0 5xx; 0 429.


## Nearest-rider query at 100,000 riders

Command: `psql … -f scripts/load-tests/knn-100k-explain.sql`. This builds a synthetic table of
100k riders across Bengaluru (about half stale) with a GiST index, runs the dispatch-shaped
KNN query, then rolls back. Second run (each run builds a fresh, cold table):

```
                                                                                                               QUERY PLAN                                                                                                               
----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=107673.25..107686.01 rows=1 width=20) (actual time=16.803..16.825 rows=20 loops=1)
   Buffers: shared hit=69, local hit=23 read=1115 written=238
   ->  Result  (cost=107673.25..107686.01 rows=1 width=20) (actual time=16.801..16.822 rows=20 loops=1)
         Buffers: shared hit=69, local hit=23 read=1115 written=238
         ->  Sort  (cost=107673.25..107673.25 rows=1 width=44) (actual time=16.775..16.777 rows=20 loops=1)
               Sort Key: ((bench_locations.location <-> '0101000020E6100000E78C28ED0D6653405396218E75F12940'::geography))
               Sort Method: top-N heapsort  Memory: 27kB
               Buffers: shared hit=69, local hit=23 read=1115 written=238
               ->  Bitmap Heap Scan on bench_locations  (cost=397.27..107673.24 rows=1 width=44) (actual time=9.698..16.519 rows=2200 loops=1)
                     Filter: ((load < capacity) AND (last_seen > (clock_timestamp() - '00:01:00'::interval)) AND st_dwithin(location, '0101000020E6100000E78C28ED0D6653405396218E75F12940'::geography, '5000'::double precision, true))
                     Rows Removed by Filter: 6227
                     Heap Blocks: exact=1031
                     Buffers: shared hit=66, local hit=23 read=1115 written=238
                     ->  Bitmap Index Scan on bench_locations_location_idx  (cost=0.00..397.26 rows=8486 width=0) (actual time=1.227..1.228 rows=8427 loops=1)
                           Index Cond: (location && _st_expand('0101000020E6100000E78C28ED0D6653405396218E75F12940'::geography, '5000'::double precision))
                           Buffers: local hit=23 read=84 written=79
 Planning:
   Buffers: shared hit=106, local read=1 written=1
 Planning Time: 1.649 ms
 Execution Time: 16.981 ms
(20 rows)
```

The GiST bounding-box scan touches 8,427 of 100,000 rows; filters leave 2,200 eligible;
a top-N heap sort returns 20. **Execution: 17.0 ms (first run 24.6 ms)**, including cold
reads of a freshly built table. An earlier warm measurement on a persistent table was
about 10 ms.

### JIT finding

With PostgreSQL's default `jit=on`, the planner's cost estimate for this query crosses the
JIT threshold, and compilation added **30–120 ms** per execution (measured warm: 119 ms →
29.6 ms with JIT on, versus 13.3 ms → 10.1 ms with it off). JIT is now disabled per
connection (`db/pool.ts`, `options: -c jit=off`) and in the compose PostgreSQL command.

## Correctness verification queries

Run automatically at the end of every simulation and test file (`GET /api/ops/invariants`,
`apps/server/src/modules/ops/invariants.ts`). Each of the ten checks must return zero rows:
`double_assignment`, `multiple_active_assignments`, `capacity_violation`, `load_mismatch` (capacity
leak), `multiple_pending_offers`, `accepted_after_expiry`, `terminal_with_live_dispatch`,
`rider_pointer_mismatch`, `accepted_without_payment` and `duplicate_payments`. See
`docs/concurrency.md` for the SQL.

## Improvements made because of measurements

- Disabled JIT: KNN went from 30–120 ms to about 10 ms.
- Location fan-out (SSE + ETA) moved after the response: it does not delay the rider's request.
- Sparse `no_rider` audit logging (first 3, then every 10th) keeps `dispatch_events` small
  while capacity is exhausted.
- Rate limits keyed per actor rather than per IP: 0 429s with 100 riders behind one IP.
- Order creation limit raised to 600/min per customer: an evaluator creating all 300 orders
  from one customer gets no 429s (`scripts/blackbox-probe.mjs`: 300 in about 1 s, 0 × 429).
- Replaced PostgreSQL `NOTIFY` with a Redis message sent after the commit. `NOTIFY` takes a
  database-wide lock at commit, so under load commits queued behind each other while holding
  order and rider row locks.
- `ROAD_FACTOR` raised from 1.35 to 1.5 after comparing it with real road distances (below).

## Several instances on one machine

`scripts/load-tests/multi-instance.sh` starts API and worker copies behind a small balancer, each
time with a fresh database. Runs on 2026-12-23, evaluator scenario, no CPU limits, everything on
the same laptop:

| | 1 API + 1 worker | 2 APIs + 2 workers | 2 + 2, one of each killed mid-run |
| --- | --- | --- | --- |
| Orders created / assigned / delivered | 300 / 300 / 300 | 300 / 300 / 300 | 300 / 300 / 300 |
| Double assignments, capacity violations | 0, 0 | 0, 0 | 0, 0 |
| Late accepts rejected | 15 of 15 | 15 of 15 | 19 of 19 |
| Duplicate parallel accepts → extra assignments | 600 → 0 | 600 → 0 | 600 → 0 |
| 5xx and network errors | 0 | 0 | 0 |
| API latency p50 / p95 / p99 | 7 / 56 / 157 ms | 10 / 293 / 1,050 ms | 7 / 94 / 316 ms |
| READY → first offer p50 / p95 / p99 | 0 / 0.1 / 0.1 s | 0.1 / 1.3 / 2.3 s | 0 / 0.2 / 0.5 s |
| READY → assigned p50 / p95 / p99 | 1.5 / 31 / 32.3 s | 1.7 / 31.2 / 33.9 s | 1.6 / 31.5 / 32.6 s |
| Simulated rider trips using a road route | 769 of 769 | 550 of 768 | 768 of 768 |
| Invariant checks | all zero | all zero | all zero |

**A second instance is not faster on one laptop.** All copies, PostgreSQL, Redis, OSRM and the
load generator share eight cores, so extra processes only add competition. In the 2 + 2 run the
routing service also missed its 400 ms limit at times, and those trips used the estimate. Each
configuration ran once, so small differences between columns mean little. What the runs show is
that the guarantees hold across instances and that a killed instance loses nothing.

The 31 s tail of READY → assigned comes from the riders who deliberately ignore an offer: the
order waits out their 30 s.

`multi-instance.sh checks` also passed 15 of 15: one order from 100 parallel creates with the same
key on two instances, one assignment from 20 parallel accepts, a webhook sent to both applied
once, status events in order and replayed on the other instance, shared rate limits, and a session
renewed and ended across instances.

## Road distances against straight lines

1,196 point pairs in the Bengaluru extract, OSRM road distance ÷ straight line:
p10 1.28, **p50 1.54**, p90 2.09, mean 1.65. The earlier factor of 1.35 was too low for this city,
so estimates now use 1.5. That was with OSRM's car profile, which looks for the fastest road. Riders now get the
**shortest** one (`build-graph.sh`, 26 December 2026): on 299 random trips it was never longer, and shorter on 256 of
them, by 384 m (7.8%) on average. Measured again on 1,200 pairs up to 3 km apart, as between a rider and a
restaurant: p10 1.24, **p50 1.48**, p90 2.06, mean 1.61, so 1.5 stays. A single factor is still wrong for many trips, which is why OSRM is
used when it is available.

## Overload behaviour (CPU-starved containers)

`scripts/load-tests/overload.sh <image>`: Postgres limited to 0.6 CPU, API to 0.8, worker to 0.4; 300 riders pinging every
second (15x the brief's rate), 6 new orders per second and offer polling, for 40 s. Own database and Redis DB. Same script,
limits and machine for both runs (2026-12-23).

| | before (`324a8f9`) | after |
|---|---|---|
| HTTP 500 | 3,838 | **0** |
| Location pings answered 202 | 9,363 of 11,977 | **11,982 of 11,982** |
| Location p50 / p95 | 6,163 / 10,914 ms | **265 / 1,989 ms** |
| Orders that reached READY | 123 | **239 of 239** |
| Offers accepted | 31 (4 accepts failed with 500) | **234 of 234** |
| Offer polls answered 503 + `Retry-After` | 0 (1,104 were 500) | 1,499 of 4,182 |
| Outbox: max backlog / oldest event | 262 / 6.4 s | **36 / 2.2 s** |
| Outbox empty after load ended | 3.5 s | **0.2 s** |
| Invariant violations | 0 | 0 |

What changed: pings are group-committed (one multi-row upsert for everything waiting) on their own 4-connection pool;
location fan-out keeps only the newest fix per rider and reads active orders once per batch; ETA and route refreshes no
longer run inside the outbox transaction; one worker relays at a time, in order per order and in parallel across orders;
reads are shed first when more than 60 requests wait for a connection; connection and statement timeouts are 503, not 500.

A repeat on the final build (2026-12-23) gave 0 × HTTP 500, 11,988 of 11,988 pings accepted
(p50 / p95 658 / 2,105 ms), 239 of 239 orders READY, 0 double accepts, a backlog of at most 75
events (oldest 1.9 s) that was gone 1.5 s after the load ended, and 0 invariant violations.
1,964 of 4,188 offer polls got 503. In this repeat 180 offers were accepted by the time the load stopped. The script now starts its own PostgreSQL, so the two runs above and this
one are not a strict comparison.

## Remaining limitations

- One machine, with the load generator sharing CPU with the stack. Several instances ran on that
  same machine; separate hosts and network latency were not tested.
- In the evaluator scenario riders move at 150 m/s, so its delivery times aren't realistic. The profiles above use
  20–40 km/h.
- The longest run took orders for 10 minutes. No full day was simulated. For a longer one:
  `pnpm bench soak --rate 1 --minutes 60`.
- The simulator is the load tool (not k6). It measures from the client side and shares the CPU with the servers.
- The 100k-rider figure is a single query on a synthetic table, not sustained ingestion at
  20k pings/s.
