# Scalability

The brief's city does 50,000 orders per day, about 0.6 per second on average and maybe
3–5 per second at the dinner peak. The evaluator's burst is 300 orders in 120 s
(2.5 per second) with 100 riders pinging every 5 s (20 writes per second). Measured
locally on a laptop, the whole stack handled that without errors (current latencies are in
`performance-results.md`). The numbers below show where it stops scaling and what comes next.

## Location writes

| Active riders | Pings/s at 5 s | What happens |
| --- | --- | --- |
| 100 | 20 | Trivial. One upsert per ping into a 1-row-per-rider table. |
| 10,000 | 2,000 | Fine on one PostgreSQL primary with a few API instances. Pings that arrive together are group-committed as one multi-row upsert on a separate 4-connection pool. Each one is a small update (`rider_locations` keeps no history), with a GiST index update and a PK lookup. Fan-out to SSE happens after the response. |
| 100,000 | 20,000 | Write amplification on the GiST index becomes the bottleneck. Next step: **Redis GEO as the write buffer** (`GEOADD` per ping, ~100k ops/s on one shard) with a 1 s batch flush into PostgreSQL (`INSERT … SELECT FROM unnest(…) ON CONFLICT`), plus partitioning riders by city/H3 region across shards. Dispatch would read candidates from Redis `GEOSEARCH` and then re-check eligibility in the PostgreSQL transaction, which stays the source of truth for capacity. |

Why not Redis GEO from day one: it would create a second source of truth for "where is the
rider and are they online", and dispatch would need a consistency story between the two.
At the evaluated scale, PostGIS alone is simpler and fast enough. The freshness predicate
(last contact and last position both newer than 60 s, by the database clock) means offline detection costs nothing extra.

## Nearest-rider queries

KNN on the GiST index, bounded by `ST_DWithin`. A rolled-back benchmark with **100,000
riders** across Bengaluru returns the 20 nearest eligible riders in about **10 ms** warm
(JIT off). The bounding-box index scan touches about 8.5k rows out of 100k
(see `performance-results.md`). That's why the app disables PostgreSQL JIT per connection:
JIT added 30–120 ms to this exact query.

## API instances

Stateless apart from SSE connections. Any instance can serve any request:

- SSE fan-out goes through Redis pub/sub. Each process holds **one** subscriber connection
  and multiplexes channels in memory (`tracking/hub.ts`).
- Reconnects land on any instance; `Last-Event-ID` replays from the per-order Redis Stream.
- Rate limits are in Redis, so they hold across instances.
- Refresh sessions are in PostgreSQL, so a session started on one instance renews on another.

Tested with two APIs and two workers on one laptop (`scripts/load-tests/multi-instance.sh`):
15 cross-instance checks, the evaluator scenario, and a failover run that killed one of each.
Results are in `performance-results.md`. Separate machines have not been tested.

Rough capacity per Node instance: a few thousand idle SSE connections (15 s heartbeats) and
hundreds of requests per second. Scale horizontally behind a load balancer with long idle
timeouts for SSE.

## Workers

- Dispatch consumers scale with `DISPATCH_CONCURRENCY` per process and with replicas.
  Correctness comes from row locks (per order), so replicas never conflict globally.
- One worker relays the outbox at a time (advisory lock), in order per order and in parallel
  across orders. Another takes over if it dies. One relay is the ceiling: to go further,
  partition the outbox by city or by a hash of the order id, with one lock per partition.
- The sweeper runs in every replica; it is cheap and safe to repeat. Demand zones and the checks for
  silent riders run in one replica at a time (a claim in Redis, only to save work).

## PostgreSQL

- The hot tables are tiny (pending offers, waiting orders) and covered by partial indexes.
- Pooling: 30 connections per process by default. At 10+ instances, put PgBouncer in
  transaction mode in front. The app uses no `LISTEN`, and its advisory lock is
  transaction-scoped, so both work in that mode.
- Growth: `dispatch_events` (7 days), `outbox` (24 h), `idempotency_keys` (24 h) and
  `payment_rejections` (7 days) are pruned. Orders and payments are permanent and can be
  partitioned by month at large scale.
- History doesn't slow down live work. With 200,000 finished orders, the queries that run every few
  seconds read only recent rows (migration 008). Only the correctness checks on the System page still
  read everything (about 0.5 s), because that is their purpose.

## 500,000 orders per day (10×)

About 6 orders/s average and 30/s at peak, with roughly 10k–20k active riders:

1. 3–6 API instances, 2–3 worker instances, PgBouncer, and one PostgreSQL primary plus a
   read replica for ops dashboards and analytics.
2. Shard the dispatch domain by city (separate queues per city; orders never cross cities).
3. Keep location writes in PostgreSQL up to about 5k pings/s, then switch to Redis GEO
   buffering (above).
4. Move ops dashboards to pre-aggregated counters instead of on-demand `count(*)`.
5. Run OSRM replicas behind the API and workers. One local instance serves today's ETAs.
