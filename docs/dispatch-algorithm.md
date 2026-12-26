# Dispatch algorithm

Code: `apps/server/src/modules/dispatch/engine.ts` → `dispatchOrder(orderId, reason)`.
It runs **only in the worker**, triggered by the BullMQ `dispatch` queue. Jobs come from:

- the outbox relay, on `order.ready`,
- the 1 s sweeper (`dueOrders()`), for READY orders whose retry time has come and that have no live offer,
- a "kick" when a rider comes online or frees capacity (`reconsiderNear()` makes nearby waiting orders due now).

Each job is deduplicated by order until it succeeds or has failed for good (`enqueueDispatch()`). Duplicates that slip through are
harmless (see `concurrency.md`).

## Steps (one transaction)

1. **Lock the order** (`SELECT … FOR UPDATE`). Skip unless it's `READY` with no rider.
2. **Pending offer?** An unexpired one means work is in flight, so skip. An expired one
   (expiry job late) is expired right here, exactly once.
3. **Fairness.** Exclude riders who already rejected the order or let it expire. If that
   leaves nobody, run a second round that only excludes riders who *rejected* it, so an
   order is never stranded because everyone nearby once timed out.
4. **Candidates.** PostGIS KNN, nearest first, in pages of 20. If nobody on a page fits, the next page is read,
   up to 200 riders:

   ```sql
   where ST_DWithin(l.location, p.pt, $radius)                         -- GiST-indexed bounding filter
     and l.last_seen > clock_timestamp() - make_interval(secs => 60)    -- in contact, by DB clock
     and l.position_at > clock_timestamp() - make_interval(secs => 60)  -- and with a recent position
     and r.status = 'ONLINE' and r.load < r.capacity
   order by l.location <-> p.pt                                        -- index-assisted distance order
   ```

5. **Batching tiers** (bonus, `BATCHING_ENABLED`). Idle riders, and busy riders whose trip
   fits this order, come first, nearest first, however many pages away. Busy riders whose trip
   doesn't fit are the *fallback*: they are used only when nobody else in the radius can take the
   order, so free capacity is never wasted while food waits. The offer records which case applied:
   `idle`, `batch_compatible` or `capacity_fallback` (`batching_off` when the feature is off).
6. **Reserve atomically**, walking that list:

   ```sql
   update riders set load = load + 1
    where id = $1 and load < capacity and status = 'ONLINE'
      and exists (select 1 from rider_locations where rider_id = $1 and <the same two freshness rules>)
   returning load
   ```

   Zero rows means the rider filled up or went offline since the candidate query, so try
   the next one. If the rider took another order in the meantime, the fit is judged again now
   that their row is locked. If the new order no longer fits, the slot is given back
   (savepoint) and the search goes on, so two orders dispatched at the same moment can't be
   batched on outdated facts.
7. **Create the offer.** `expires_at = clock_timestamp() + 30 s`; the decision is recorded
   as JSON (rule, distance, tier, radius, surge explanation, batch metrics). Also writes a
   `dispatch_events` row and outbox `offer.created`. The relay then notifies the rider and
   schedules `expire-<offerId>` 30.25 s later.
8. **Nobody available.** The order stays `READY` and unassigned with capped exponential
   backoff (2 s, 4 s, 8 s … max 20 s via `next_dispatch_at`). Capacity release or a rider
   coming online resets the backoff immediately. No tight loops.
9. **Giving up.** An order that has searched for `DISPATCH_GIVE_UP_MINUTES` (15) with no open
   offer is cancelled by the system and refunded, in the same transaction that would have
   searched again. `orders.waiting_since` marks the start of the search.

## Default rule: nearest eligible rider

Surge never changes *who* wins among eligible riders. It only widens the search radius
when a zone is undersupplied. With batching on, a route-compatible busy rider can rank
before a farther idle rider only when both are eligible, and the decision JSON records that
(`tier: batch_compatible`).

## Expiry and timeout

- `expireOffer(offerId)`: lock the order, then run a guarded
  `UPDATE … WHERE status='PENDING' AND expires_at <= clock_timestamp()`; on success,
  release the slot and make the order due now.
- The sweeper runs `expireOverdueOffers()` every second as a fallback for delayed or lost jobs.
- Late accept: `409 OFFER_EXPIRED`, decided by the database clock inside the accept
  transaction, whether or not the expiry job has run.

## A rider who disappears after accepting

Every 5 s the worker runs `releaseSilentRiders()`. A READY order whose rider has sent no
location for `REASSIGN_AFTER_SILENT_SECONDS` (180) goes back to the search: the assignment is
cancelled, the slot is released once, and `order.unassigned` is written to the outbox, all in
one transaction. The order gets a full new search period. If the rider returns, their old accept
gets `409 ORDER_NOT_AVAILABLE`. They can be offered the order again, but only after every other nearby
rider and only once they have sent a location.

After pickup the order stays with the rider, because the food does too. Operations sees it as
`RIDER_OFFLINE`.

## Surge-aware dispatch (bonus)

`surge.ts`. The city is divided into H3 cells (resolution 7, about 5 km² each). Every 5 s
the worker computes, per cell:

- waiting READY orders, pending offers, free slots of fresh online riders, idle riders,
- arrivals per minute (last 10 min) and average READY→assigned delay (last 15 min).

```
demand = waiting + arrivals_per_min × 2
ratio  = demand / max(free_slots, 1)
level  = HIGH (≥2) · ELEVATED (≥1) · NORMAL
radius = DISPATCH_MAX_RADIUS_M (HIGH) · midpoint (ELEVATED) · DISPATCH_RADIUS_M (NORMAL)
```

Offers that are out are shown but not counted as demand, because each already holds a slot that
`free_slots` no longer contains. Free slots include those in the neighbouring cells. The figures
expire after 20 s: if the worker stops, dispatch falls back to the standard radius instead of
using old numbers.

Each offer stores the human-readable explanation, for example *"demand 1.2 … vs supply 0
free slots → ratio 1.2; search radius widened to 7000 m. Nearest eligible rider is still
chosen."* The ops map shades cells by level, and HIGH cells carry a repositioning
suggestion. Customer prices are never touched. Ordering by `ready_at` in `dueOrders()`
prioritizes long-waiting orders.

## Batching (bonus)

`route-planner.ts`:

- `planRoute(start, jobs)` finds the stop sequence with the least distance plus delivery times, each
  pickup before its drop-off. Up to five orders it is exact (dynamic programming over what has been
  picked up and delivered). Above that, orders are inserted one at a time at their cheapest
  place and then moved while that helps. Both take about a millisecond at every allowed capacity (1 to 10). In dispatch, distances are
  estimated as haversine × `ROAD_FACTOR` 1.5, because the transaction must not wait for a
  network service. The accepted route shown to people uses OSRM when it runs. Times use `AVG_SPEED_KMPH` 22 plus pickup (3 min) and
  drop-off (2 min) overhead.
- `checkBatch(rider, existing, job, limits)` accepts the new order only if all three hold:
  - pickup gap ≤ `BATCH_MAX_PICKUP_GAP_M` (1500 m) from the rider or an un-picked pickup,
  - detour (extra distance minus the order's own trip) ≤ `BATCH_MAX_DETOUR_M` (2500 m),
  - delay added to any existing delivery ≤ `BATCH_MAX_DELAY_MIN` (12 min).

An order that fails a check goes to another rider. Only when nobody else in the radius has a free
slot does it go to that rider anyway, labelled `capacity_fallback` with the check that failed. So the
limits decide which rider is preferred, and are not a promise that no trip ever exceeds them.
`tomato_dispatch_tier_total` in `/metrics` counts each case.

Capacity is still enforced by the same reservation. Every order keeps its own tracking
stream and ETA, computed for that customer's drop-off position in the shared route. No
customer data crosses orders; the customer is told that the rider also has another delivery. Proven in
`test/unit/planning.test.ts` (each limit), `test/unit/route-planner.test.ts` (best route, speed) and
`test/concurrency/candidates.test.ts` (compatible and incompatible riders, fallback, parallel dispatch).

## Scaling notes

See `scalability.md`. The per-dispatch cost is one KNN query (index-bounded) plus a few
single-row updates. Dispatch concurrency (`DISPATCH_CONCURRENCY`, default 8) and worker
replicas scale horizontally, because the order row lock serializes per order, not globally.
