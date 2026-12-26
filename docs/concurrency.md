# Concurrency and correctness

The evaluator runs 100 riders and 300 orders in two minutes, with parallel dispatch.
Correctness comes from **PostgreSQL row locks, guarded updates and constraints**. It does
not depend on a single Node process, in-memory mutexes, Redis locks or queue uniqueness.
Those layers only reduce wasted work.

All transactions run at READ COMMITTED through `withTx()` (`src/db/pool.ts`). It retries on
`40001` and `40P01`, though the fixed lock order below means deadlocks should not occur.

## Global lock order

```
orders row  →  dispatch_offers / rider_assignments rows  →  riders row
```

Every code path that touches more than one of these follows that order:

| Path | Function | Locks |
| --- | --- | --- |
| Dispatch | `dispatchOrder()` (`modules/dispatch/engine.ts`) | `orders FOR UPDATE` → guarded `UPDATE riders` |
| Accept | `acceptOffer()` (`modules/riders/service.ts`) | `orders FOR UPDATE` → `dispatch_offers FOR UPDATE` → `riders FOR NO KEY UPDATE` (is the rider still available?) |
| Expire | `expireOffer()` (`engine.ts`) | `orders FOR UPDATE` → guarded `UPDATE dispatch_offers` → `UPDATE riders` |
| Reject / cancel / deliver | `rejectOffer()`, `transitionOrder()` | `orders FOR UPDATE` → offers/assignments → riders |

Because the **order row** is the first lock everywhere, any two operations on the same order
are fully serialized. Operations on different orders only meet at the `riders` row, and
there each one either runs a single guarded `UPDATE` or takes the row lock last.

## Invariants and what enforces them

| # | Invariant | Enforced by (database) | Also by (code) |
| --- | --- | --- | --- |
| 1 | An order has at most one active assignment | `rider_assignments_one_active_per_order` partial unique index `(order_id) WHERE status='ACTIVE'`; `rider_assignments.offer_id UNIQUE` | accept checks `o.rider_id IS NULL` under the order lock |
| 2 | A rider's load never exceeds capacity | `riders_load_within_capacity CHECK (load >= 0 AND load <= capacity)` | reservation `UPDATE riders SET load=load+1 WHERE load < capacity AND status='ONLINE' AND fresh ping` |
| 3 | Only the rider's own, valid, unexpired offer can be accepted | offer row locked; `expires_at <= clock_timestamp()` evaluated **after** the lock is held | route checks `:id` = token subject; offer lookup checks `rider_id` |
| 4 | Cancelled or delivered orders get no assignment | `orders_rider_when_moving` CHECK; status re-read under lock | accept returns `409 ORDER_NOT_AVAILABLE` and closes the offer |
| 5 | At most one pending offer per order | `dispatch_offers_one_pending_per_order` partial unique index `(order_id) WHERE status='PENDING'` | dispatch skips when an unexpired PENDING offer exists |
| 6 | Capacity is released exactly once | guarded `UPDATE … WHERE status='PENDING'` / `'ACTIVE'` … `RETURNING`; `load-1` only for returned rows (`capacity.ts`) | |
| 7 | Duplicate jobs create no duplicate offers or assignments | invariants 1 and 5 plus the order lock | BullMQ deduplication by order, `dispatch-queue.test.ts` |
| 8 | An expired offer can't be accepted even if its expiry job hasn't run | `clock_timestamp()` comparison inside the accept transaction | 1 s sweeper `expireOverdueOffers()` |
| – | No acceptance before payment | `orders_paid_before_accept CHECK (status IN ('PLACED','CANCELLED') OR payment_status IN ('PAID','REFUNDED'))` | `checkTransition()` |
| – | Money adds up | `orders_total_sum CHECK (total = subtotal + delivery_fee)`; integer paise | |

`GET /api/ops/invariants` (`modules/ops/invariants.ts`) runs ten SQL checks that must all
return zero rows. The simulator calls it at the end of every run.

## Capacity: reservation model

A pending offer **reserves** a slot (`riders.load + 1`) at the moment it's created. Then:

- **accept** converts the reservation into an assignment; load is unchanged,
- **expire / reject / cancel** releases it; load goes down by 1, exactly once,
- **deliver / cancel after assignment** releases the assignment slot; load goes down by 1, exactly once.

So a rider with capacity 2 can never hold 2 assignments plus a third pending offer. Nor can
hundreds of parallel dispatches offer orders to the same rider: the guarded `UPDATE` fails
once `load = capacity`, and dispatch moves to the next-nearest candidate.

## The acceptance transaction, line by line

`acceptOffer(riderId, offerId)`:

1. Outside the transaction: look up `order_id, rider_id` for the offer. If the offer
   belongs to another rider, return `404 OFFER_NOT_FOUND`, which reveals nothing.
2. `BEGIN`
3. `SELECT … FROM orders WHERE id=$order FOR UPDATE`. This serializes against dispatch,
   expiry, cancellation and other accepts for the same order.
4. `SELECT …, expires_at <= clock_timestamp() AS expired FROM dispatch_offers WHERE id=$offer FOR UPDATE`.
   `clock_timestamp()` is read **after** both locks are granted, so time spent waiting
   for a lock counts against the rider.
5. Decide:
   - already `ACCEPTED` → idempotent 200 (same rider retried), or `409 ORDER_NOT_AVAILABLE` if the
     order was taken back since;
   - `EXPIRED` → `409 OFFER_EXPIRED`;
   - other non-PENDING → `409 OFFER_NOT_AVAILABLE`;
   - past `expires_at` but still PENDING (expiry job late) → expire it **now** through the
     guarded update (releasing the slot once), make the order due for redispatch, and
     return `409 OFFER_EXPIRED`;
   - order not READY or already has a rider → close the offer and return `409 ORDER_NOT_AVAILABLE`;
   - rider switched offline (`isSwitchedOn()`, under the rider's row lock) →
     close the offer, free the slot, make the order due again and return `409 RIDER_NOT_AVAILABLE`.
6. `UPDATE dispatch_offers SET status='ACCEPTED' … WHERE status='PENDING' AND expires_at > t.now`,
   where `t.now` is one clock reading that is also stored as `responded_at`. An accept landing
   exactly on the deadline is therefore either in time or late, never both. No row means late (step 5). Then `INSERT rider_assignments`,
   `UPDATE orders SET rider_id, assigned_at`, `INSERT dispatch_events`, and outbox `order.assigned`.
7. `COMMIT`. If any constraint fires (it shouldn't), the whole thing rolls back.

## Races, one by one

| Race | Outcome | Proven by (`test/concurrency/races.test.ts`) |
| --- | --- | --- |
| Many workers dispatch the same READY order | The first takes the order lock and inserts the offer; the rest see a PENDING offer and skip. The partial unique index backstops it. | `races.test.ts` #2 & 9 |
| N parallel accepts of one offer | One 200; the rest get the idempotent 200 for the same rider (no second assignment) or 409 | #3; simulator `duplicateAcceptProbe`: 600 duplicate accepts, 0 extra assignments |
| Offers competing for limited rider capacity | Guarded `load < capacity` update; the losers move to the next candidate | #4, #12 (batch race) |
| Accept vs expiry timer | Whichever gets the order lock first wins; the other sees the final state. A late accept is always 409. | #5, #8b; simulator `lateAcceptProbe`: 25/25 rejected |
| Concurrent status transitions | One winner, one history row | #14 |
| Accept vs cancellation | Cancellation takes the order lock and closes the pending offer, so accept gets 409; or accept wins and the cancellation releases the assignment | #6 |
| Delivery vs cancel (capacity release) | Guarded `UPDATE rider_assignments … WHERE status='ACTIVE' RETURNING`, so only one path decrements | #7 |
| Duplicate payment webhook (same id) | `payment_events` PK claim in the same transaction; the concurrent duplicate blocks, then sees the committed id → 409 | #8, `security.test.ts` |
| Different event id for an already-paid order | Recorded as `IGNORED_ALREADY_PAID` → 409, no side effects | #8 |
| 100 parallel creates with one Idempotency-Key | PK `(customer_id, operation, key)` claim; exactly 1 order, 100 identical responses | #1 |
| Worker crash after creating an offer | The offer exists with `expires_at`; the sweeper expires it if the delayed job is lost; the order redispatches | #10 |
| PostgreSQL away until a dispatch job has used up its attempts | The failed job no longer counts as a duplicate, so the sweeper queues the order again | `dispatch-queue.test.ts` |
| Silent rider's order taken back vs their pickup | Both lock the order first; the sweep reads its conditions again after the lock, so exactly one wins and the slot is released at most once | `recovery.test.ts` |
| Payment vs customer cancellation | Both lock the order; either the cancellation refunds the payment or the late payment is stored as refunded | `recovery.test.ts` |
| Rider goes silent | Eligibility checks the age of the last contact and of the last position at query time; no cleanup job required | #11 & 13 |
| Going offline vs accepting | Accept locks the rider row before judging availability, so the switch is fully before it (refused) or after it (accepted) | `accept-eligibility.test.ts` |
| Two orders dispatched to one rider at once | The fit is judged again under the rider's row lock; the second order is batched only if it really fits | `candidates.test.ts` |
| Pings of one rider on two API instances, in any order | The upsert compares device times in the row itself; the newest fix wins | `location.test.ts` |
| Cancelling, by everyone who may and at every stage, five times at once | One cancellation, one release, and the slot can be used again | `cancellation.test.ts` |

## Why not Redis locks or SERIALIZABLE?

- A Redis lock can expire while a slow transaction still runs, and it adds a second source
  of truth. Row locks are released by the database exactly when the transaction ends.
- SERIALIZABLE would also be correct, but it turns contention into retry storms at
  300 orders per 2 min. Explicit `FOR UPDATE` plus guarded updates keeps the hot path short
  and predictable. The database constraints remain the final guard either way.

## Verification queries

```sql
-- 1: more than one active assignment for an order
select order_id from rider_assignments where status='ACTIVE' group by order_id having count(*) > 1;
-- 2: load disagrees with reality (active assignments + pending offers)
select r.id from riders r
 where r.load <> (select count(*) from rider_assignments a where a.rider_id=r.id and a.status='ACTIVE')
              + (select count(*) from dispatch_offers d where d.rider_id=r.id and d.status='PENDING');
-- 5: more than one pending offer per order
select order_id from dispatch_offers where status='PENDING' group by order_id having count(*) > 1;
-- 8: offer accepted after its expiry
select o.id from dispatch_offers o where o.status='ACCEPTED' and o.responded_at > o.expires_at;
-- payment: accepted without payment
select id from orders where status in ('ACCEPTED','READY','PICKED_UP','DELIVERED') and payment_status not in ('PAID','REFUNDED');
```

The full set lives in `modules/ops/invariants.ts`.
