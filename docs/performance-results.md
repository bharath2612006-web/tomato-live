# Performance results

All numbers below were **measured**, not estimated, on one laptop. Re-run the commands to
reproduce them.

## Environment

| | |
| --- | --- |
| Machine | MacBook Air (M1, 8 cores, 8 GB RAM), macOS |
| Stack | `docker compose --profile app up --build`: the production images (Node 22, esbuild bundles) for API, worker and sim runner; PostgreSQL 17.12 + PostGIS 3.5.4 (`jit=off`); Redis 7 |
| Load generator | `pnpm simulate:eval` on the same machine (it competes for CPU with the stack) |
| Date | 2026-12-21 |

## Evaluator scenario: 100 riders, 300 orders in 120 s

Command: `pnpm simulate:eval` (preset `eval`, seed 42). Full output: `reports/sim-eval-run2-docker.txt`,
JSON report: `reports/sim-eval-2026-12-21T16-57-00-435Z.json`.

Configuration:
- 100 riders with capacity 2, 10 restaurants, 200 customers around Bengaluru (12.9716, 77.5946), 3 km spread.
- Riders ping every 5 s. Movement is accelerated (45 m/s) so that deliveries finish inside the run.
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
orders delivered                               291   (the rest were still on the road when the grace period ended)
still waiting for capacity                     0
offers seen / accepted / ignored / rejected    332 / 300 / 23 / 9
late accepts rejected                          23/23
duplicate parallel accepts -> extra successes  600 -> 0
DOUBLE ASSIGNMENTS                             0
CAPACITY VIOLATIONS                            0
max orders held by one rider                   2
batched assignments                            142
location pings (errors)                        7307 (0)
HTTP requests / 5xx+network errors / 429       32478 / 0 / 0
API latency p50/p95/p99 ms                     6.6 / 25 / 73.1
location ping p95 ms                           41.5
READY->first offer s p50/p95/p99               0 / 26.6 / 47.6
READY->assigned s p50/p95/p99                  1.8 / 36.5 / 53.2
throughput req/s                               88
server invariants                              ALL ZERO
CORRECTNESS: PASS
```

### Reading the READY→offer tail correctly

100 riders × capacity 2 = 200 slots for 300 orders, so a third of the orders **must**
queue until a delivery frees a slot. Ignored offers also wait out their 30 s timer before
moving on. Splitting by whether the order ever found *no* eligible rider before its first
offer (`scripts/load-tests/ready-to-offer.sql`, same run):

```
       segment       | orders | p50_s | p95_s | p99_s | max_s
---------------------+--------+-------+-------+-------+-------
 capacity available  |    237 |  0.02 |  0.05 |  0.08 |  0.19
 waited for capacity |     63 | 11.81 | 46.56 | 52.62 | 54.89
```

**When an eligible rider exists, the first offer goes out within 0.2 s, worst case.** The
long tail is queueing behind exhausted capacity, and it drains as deliveries complete.

### Earlier run (dev processes, before the JIT/ETA/trust-proxy changes)

`reports/sim-eval-run1.txt`, same preset, run against `pnpm dev` (tsx):

- 300/300 assigned, 0 double assignments, 0 capacity violations, 23/23 late accepts rejected.
- API p50/p95/p99 4.7 / 23 / 64.6 ms; 21,631 requests; 0 5xx; 0 429.

The two runs agree.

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
- Location fan-out (SSE + ETA) moved after the response: location p95 is 41.5 ms under load.
- Sparse `no_rider` audit logging (first 3, then every 10th) keeps `dispatch_events` small
  while capacity is exhausted.
- Rate limits keyed per actor rather than per IP: 0 429s with 100 riders behind one IP.
- Order creation limit raised to 600/min per customer: an evaluator creating all 300 orders
  from one customer gets no 429s (`scripts/blackbox-probe.mjs`: 300 in about 1 s, 0 × 429).

## Remaining limitations

- One machine, with the load generator sharing CPU with the stack. No multi-instance or
  network-latency test was run.
- Rider movement is accelerated in simulations, so delivery times aren't realistic. Dispatch
  and API latencies are.
- No k6 soak test. The simulator is the load tool, and it measures from the client side.
- The 100k-rider figure is a single query on a synthetic table, not sustained ingestion at
  20k pings/s.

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
