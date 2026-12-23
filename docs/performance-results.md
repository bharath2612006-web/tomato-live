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

## Evaluator scenario: 100 riders, 300 orders in 120 s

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
so estimates now use 1.5. A single factor is still wrong for many trips, which is why OSRM is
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
- Rider movement is accelerated in simulations, so delivery times aren't realistic. Dispatch
  and API latencies are.
- No k6 soak test. The simulator is the load tool, and it measures from the client side.
- The 100k-rider figure is a single query on a synthetic table, not sustained ingestion at
  20k pings/s.
