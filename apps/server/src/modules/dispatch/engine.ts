import { pool, withTx, type Tx } from '../../db/pool';
import { config } from '../../config';
import { emit } from '../../lib/outbox';
import { logger } from '../../lib/logger';
import { offersTotal } from '../../lib/metrics';
import { applyTransition } from '../orders/service';
import { closePendingOffers, releaseAssignment } from './capacity';
import { checkBatch, type BatchCheck, type Job } from './route-planner';
import { zoneDecision } from './surge';

/**
 * DISPATCH (runs only in the worker, never inside an HTTP request).
 *
 * Safety argument, in short:
 *  - The order row is locked FOR UPDATE first, so two workers dispatching the
 *    same order serialize; the second sees the pending offer and stops.
 *  - The unique partial index dispatch_offers(order_id) WHERE status='PENDING'
 *    makes a second live offer impossible even if that logic were wrong.
 *  - A rider's slot is reserved by one conditional UPDATE
 *    (load < capacity AND online AND fresh ping); Postgres re-checks the WHERE
 *    after waiting for a concurrent writer, and CHECK (load <= capacity) is the
 *    final backstop. Pending offers count toward load, so a rider can never
 *    hold more offers + assignments than capacity.
 */

export type DispatchResult =
  | { result: 'offered'; offer_id: string; rider_id: string; distance_m: number; batch: boolean }
  | { result: 'no_rider'; next_attempt_in_ms: number; radius_m: number }
  | { result: 'gave_up' }
  | { result: 'skipped'; reason: string };

type Candidate = { id: string; load: number; capacity: number; distance_m: number; lat: number; lng: number };

const OFFLINE = () => config.RIDER_OFFLINE_AFTER_SECONDS;

async function findCandidates(tx: Tx, pickup: { lat: number; lng: number }, radiusM: number, exclude: string[]) {
  // KNN over the GiST index (<->), bounded by ST_DWithin; freshness uses the DB clock.
  const r = await tx.query<Candidate>(
    `select r.id, r.load, r.capacity,
            ST_Distance(l.location, p.pt)::int as distance_m,
            ST_Y(l.location::geometry) lat, ST_X(l.location::geometry) lng
       from rider_locations l
       join riders r on r.id = l.rider_id
       cross join (select ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography pt) p
      where ST_DWithin(l.location, p.pt, $3)
        and l.last_seen > clock_timestamp() - make_interval(secs => $4)
        and r.status = 'ONLINE'
        and r.load < r.capacity
        and not (r.id = any($5::uuid[]))
      order by l.location <-> p.pt
      limit 20`,
    [pickup.lng, pickup.lat, radiusM, OFFLINE(), exclude],
  );
  return r.rows;
}

/** Orders a busy rider already holds (assigned, or offered and not yet answered). */
async function riderJobs(tx: Tx, riderIds: string[]) {
  if (!riderIds.length) return new Map<string, Job[]>();
  const r = await tx.query(
    `select x.rider_id, o.id order_id, o.status,
            ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
            ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
       from (select rider_id, order_id from rider_assignments where status='ACTIVE' and rider_id = any($1::uuid[])
             union all
             select rider_id, order_id from dispatch_offers where status='PENDING' and rider_id = any($1::uuid[])) x
       join orders o on o.id = x.order_id`,
    [riderIds],
  );
  const m = new Map<string, Job[]>();
  for (const row of r.rows) {
    const list = m.get(row.rider_id) ?? [];
    list.push({ order_id: row.order_id, picked: row.status === 'PICKED_UP', pickup: { lat: row.plat, lng: row.plng }, dropoff: { lat: row.dlat, lng: row.dlng } });
    m.set(row.rider_id, list);
  }
  return m;
}

export async function dispatchOrder(orderId: string, reason = 'event'): Promise<DispatchResult> {
  const pre = await pool.query(`select zone from orders where id=$1`, [orderId]);
  const surge = await zoneDecision(pre.rows[0]?.zone ?? null);

  return withTx(async (tx) => {
    const o = (await tx.query(
      `select id, status, payment_status, rider_id, customer_id, restaurant_id, dispatch_attempts, zone,
              extract(epoch from clock_timestamp() - coalesce(waiting_since, ready_at))::float8 waited_s,
              ST_Y(pickup_location::geometry) plat, ST_X(pickup_location::geometry) plng,
              ST_Y(dropoff_location::geometry) dlat, ST_X(dropoff_location::geometry) dlng
         from orders where id = $1 for update`, [orderId],
    )).rows[0];
    if (!o) return { result: 'skipped', reason: 'order not found' };
    if (o.status !== 'READY') return { result: 'skipped', reason: `order is ${o.status}` };
    if (o.rider_id) return { result: 'skipped', reason: 'already assigned' };

    // Duplicate job / concurrent worker: an unexpired pending offer means work is in flight.
    const pending = (await tx.query(`select id, rider_id, expires_at <= clock_timestamp() expired from dispatch_offers where order_id=$1 and status='PENDING'`, [orderId])).rows[0];
    if (pending && !pending.expired) return { result: 'skipped', reason: 'offer already pending' };
    if (pending?.expired) {
      // Expiry job is late: expire it here (exactly-once via the guarded update).
      const closed = await closePendingOffers(tx, orderId, 'EXPIRED', { onlyExpired: true });
      for (const c of closed) await recordExpiry(tx, o, c.id, c.rider_id, 'dispatch');
    }

    // Food nobody can deliver: end the order rather than search forever. Checked only when no offer is
    // open, so a rider who is still deciding keeps their 30 seconds.
    if (config.DISPATCH_GIVE_UP_MINUTES > 0 && o.waited_s >= config.DISPATCH_GIVE_UP_MINUTES * 60) {
      await applyTransition(tx, o, 'CANCELLED', { role: 'SYSTEM', id: null }, `No rider was available within ${config.DISPATCH_GIVE_UP_MINUTES} minutes`);
      return { result: 'gave_up' };
    }

    // Fairness: skip riders who already rejected this order, let it expire, or lost it by going silent.
    const tried = (await tx.query(`select distinct rider_id from dispatch_offers where order_id=$1 and status in ('REJECTED','EXPIRED','ACCEPTED')`, [orderId])).rows.map((r) => r.rider_id);
    const pickup = { lat: o.plat, lng: o.plng };
    let candidates = await findCandidates(tx, pickup, surge.radius_m, tried);
    let secondRound = false;
    if (!candidates.length && tried.length) {
      // Everyone nearby has seen it: allow riders who merely timed out, and one who lost the order if
      // they have sent a location since the search restarted. Never those who rejected.
      const excluded = (await tx.query(
        `select distinct f.rider_id from dispatch_offers f join orders o on o.id=f.order_id
         where f.order_id=$1 and (f.status='REJECTED' or (f.status='ACCEPTED'
           and not exists (select 1 from rider_locations l where l.rider_id=f.rider_id and l.last_seen > o.waiting_since)))`, [orderId])).rows.map((r) => r.rider_id);
      candidates = await findCandidates(tx, pickup, surge.radius_m, excluded);
      secondRound = true;
    }

    // Batching: riders already carrying orders are checked against their
    // route (detour, pickup gap, delay). Idle riders and route-compatible busy
    // riders are ranked first, nearest first; incompatible busy riders come
    // after them, so free capacity is never left unused while an order waits.
    const busy = candidates.filter((c) => c.load > 0).map((c) => c.id);
    const jobs = config.BATCHING_ENABLED ? await riderJobs(tx, busy) : new Map<string, Job[]>();
    const newJob: Job = { order_id: o.id, picked: false, pickup, dropoff: { lat: o.dlat, lng: o.dlng } };
    const batchInfo = new Map<string, BatchCheck>();
    const preferred: Candidate[] = [];
    const fallback: Candidate[] = [];
    for (const c of candidates) {
      const existing = jobs.get(c.id) ?? [];
      if (c.load === 0 || !config.BATCHING_ENABLED || !existing.length) { preferred.push(c); continue; }
      const chk = checkBatch({ lat: c.lat, lng: c.lng }, existing, newJob, {
        maxDetourM: config.BATCH_MAX_DETOUR_M, maxPickupGapM: config.BATCH_MAX_PICKUP_GAP_M, maxDelayMin: config.BATCH_MAX_DELAY_MIN,
      });
      batchInfo.set(c.id, chk);
      (chk.compatible ? preferred : fallback).push(c);
    }
    const eligible = [...preferred, ...fallback]; // each list keeps nearest-first order

    for (const c of eligible) {
      // Atomic reservation. 0 rows => rider filled up / went offline meanwhile; try next.
      const reserved = await tx.query(
        `update riders r set load = load + 1
          where r.id = $1 and r.load < r.capacity and r.status = 'ONLINE'
            and exists (select 1 from rider_locations l where l.rider_id = r.id and l.last_seen > clock_timestamp() - make_interval(secs => $2))
          returning load, capacity`,
        [c.id, OFFLINE()],
      );
      if (!reserved.rowCount) continue;

      const batch = batchInfo.get(c.id);
      const decision = {
        rule: 'nearest_eligible',
        reason,
        distance_m: c.distance_m,
        candidates_considered: candidates.length,
        excluded_previous: tried.length,
        second_round: secondRound,
        radius_m: surge.radius_m,
        surge: { level: surge.level, ratio: surge.ratio, explanation: surge.explanation },
        tier: batch ? (batch.compatible ? 'batch_compatible' : 'capacity_fallback') : 'idle',
        ...(batch ? { batch: { compatible: batch.compatible, extra_m: batch.extra_m, detour_m: batch.detour_m, pickup_gap_m: batch.pickup_gap_m, max_delay_min: batch.max_delay_min, reason: batch.reason } } : {}),
      };
      const offer = (await tx.query(
        `insert into dispatch_offers(order_id, rider_id, distance_m, is_batch, attempt, decision, expires_at)
         values ($1,$2,$3,$4,$5,$6, clock_timestamp() + make_interval(secs => $7))
         returning id, expires_at`,
        [o.id, c.id, c.distance_m, !!batch?.compatible, o.dispatch_attempts + 1, JSON.stringify(decision), config.OFFER_TTL_SECONDS],
      )).rows[0];
      await tx.query(`update orders set dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = null where id=$1`, [o.id]);
      await tx.query(`insert into dispatch_events(order_id, rider_id, offer_id, type, details) values ($1,$2,$3,'offer_created',$4)`, [o.id, c.id, offer.id, JSON.stringify(decision)]);
      await emit(tx, {
        type: 'offer.created', order_id: o.id, rider_id: c.id, customer_id: o.customer_id, restaurant_id: o.restaurant_id,
        data: { offer_id: offer.id, expires_at: offer.expires_at, distance_m: c.distance_m, batch: !!batch?.compatible, surge_level: surge.level },
      });
      offersTotal.inc({ outcome: 'created' });
      return { result: 'offered', offer_id: offer.id, rider_id: c.id, distance_m: c.distance_m, batch: !!batch?.compatible };
    }

    // Nobody available: stay READY/unassigned and back off (capped exponential).
    // Capacity-release events and riders coming online reset next_dispatch_at.
    const delay = Math.min(config.DISPATCH_RETRY_BASE_MS * 2 ** Math.min(o.dispatch_attempts, 6), config.DISPATCH_RETRY_MAX_MS);
    await tx.query(
      `update orders set dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = clock_timestamp() + make_interval(secs => $2) where id=$1`,
      [o.id, delay / 1000],
    );
    // Log the first few and then every 10th miss to keep the audit trail bounded.
    if (o.dispatch_attempts < 3 || o.dispatch_attempts % 10 === 0) {
      await tx.query(`insert into dispatch_events(order_id, type, details) values ($1,'no_rider',$2)`, [o.id, JSON.stringify({
        candidates_in_radius: candidates.length, preferred: preferred.length, fallback: fallback.length, radius_m: surge.radius_m, surge_level: surge.level, retry_in_ms: delay,
      })]);
    }
    return { result: 'no_rider', next_attempt_in_ms: delay, radius_m: surge.radius_m };
  });
}

async function recordExpiry(tx: Tx, o: { id: string; customer_id: string; restaurant_id: string }, offerId: string, riderId: string, by: string) {
  await tx.query(`insert into dispatch_events(order_id, rider_id, offer_id, type, details) values ($1,$2,$3,'offer_expired',$4)`, [o.id, riderId, offerId, JSON.stringify({ by })]);
  await tx.query(`update orders set next_dispatch_at = clock_timestamp() where id=$1 and status='READY' and rider_id is null`, [o.id]);
  await emit(tx, { type: 'offer.expired', order_id: o.id, rider_id: riderId, customer_id: o.customer_id, restaurant_id: o.restaurant_id, data: { offer_id: offerId } });
  offersTotal.inc({ outcome: 'expired' });
}

/** Expire one offer if (and only if) it is still pending and past expires_at by the DB clock. */
export async function expireOffer(offerId: string, by = 'timer'): Promise<boolean> {
  const head = (await pool.query(`select order_id from dispatch_offers where id=$1 and status='PENDING'`, [offerId])).rows[0];
  if (!head) return false;
  return withTx(async (tx) => {
    const o = (await tx.query(`select id, customer_id, restaurant_id from orders where id=$1 for update`, [head.order_id])).rows[0];
    if (!o) return false;
    const closed = await closePendingOffers(tx, o.id, 'EXPIRED', { offerId, onlyExpired: true });
    for (const c of closed) await recordExpiry(tx, o, c.id, c.rider_id, by);
    return closed.length > 0;
  });
}

/** Sweeper fallback: expire every overdue offer even if its delayed job never ran. */
export async function expireOverdueOffers(limit = 500) {
  const r = await pool.query(`select id from dispatch_offers where status='PENDING' and expires_at <= clock_timestamp() order by expires_at limit $1`, [limit]);
  let n = 0;
  for (const row of r.rows) {
    try { if (await expireOffer(row.id, 'sweeper')) n++; } catch (err) { logger.warn({ err, offer: row.id }, 'expire failed'); }
  }
  return n;
}

/** READY orders with no rider and no live offer whose retry time has come (oldest first). */
export async function dueOrders(limit = 300) {
  const r = await pool.query(
    `select o.id from orders o
      where o.status='READY' and o.rider_id is null
        and (o.next_dispatch_at is null or o.next_dispatch_at <= clock_timestamp())
        and not exists (select 1 from dispatch_offers d where d.order_id=o.id and d.status='PENDING')
      order by o.ready_at
      limit $1`, [limit],
  );
  return r.rows.map((x) => x.id as string);
}

/**
 * A rider who accepted and then went silent before pickup loses the order, and the search starts
 * again. After pickup the food is with them, so the order stays and operations sees RIDER_OFFLINE.
 * Accepting counts as a sign of life. Returns the orders that were taken back.
 */
export async function releaseSilentRiders(limit = 200) {
  if (!config.REASSIGN_AFTER_SILENT_SECONDS) return [];
  const silent = `o.status='READY' and o.rider_id is not null
    and o.assigned_at < clock_timestamp() - make_interval(secs => $1)
    and not exists (select 1 from rider_locations l where l.rider_id=o.rider_id and l.last_seen >= clock_timestamp() - make_interval(secs => $1))`;
  const due = await pool.query(`select o.id from orders o where ${silent} limit $2`, [config.REASSIGN_AFTER_SILENT_SECONDS, limit]);
  const released: string[] = [];
  for (const { id } of due.rows) {
    const done = await withTx(async (tx) => {
      // Two steps: the condition must be read after the lock is held, or a pickup committed meanwhile is missed.
      await tx.query(`select 1 from orders where id=$1 for update`, [id]);
      const o = (await tx.query(`select o.id, o.rider_id, o.customer_id, o.restaurant_id from orders o where o.id=$2 and ${silent}`, [config.REASSIGN_AFTER_SILENT_SECONDS, id])).rows[0];
      if (!o) return false;
      await releaseAssignment(tx, id, 'CANCELLED');
      await tx.query(
        `update orders set rider_id=null, assigned_at=null, waiting_since=clock_timestamp(), next_dispatch_at=clock_timestamp(), dispatch_attempts=0, updated_at=clock_timestamp() where id=$1`, [id]);
      await tx.query(`insert into dispatch_events(order_id, rider_id, type, details) values ($1,$2,'rider_unassigned',$3)`, [id, o.rider_id, JSON.stringify({ silent_for_more_than_s: config.REASSIGN_AFTER_SILENT_SECONDS })]);
      await emit(tx, { type: 'order.unassigned', order_id: id, rider_id: o.rider_id, customer_id: o.customer_id, restaurant_id: o.restaurant_id });
      return true;
    }).catch((err) => { logger.warn({ err, order: id }, 'release of silent rider failed'); return false; });
    if (done) released.push(id);
  }
  return released;
}

/** Capacity freed / rider back online: make nearby waiting orders due now. */
export async function reconsiderNear(riderId: string) {
  const r = await pool.query(
    `update orders o set next_dispatch_at = clock_timestamp()
       from rider_locations l
      where l.rider_id = $1 and o.status='READY' and o.rider_id is null
        and o.next_dispatch_at > clock_timestamp()
        and ST_DWithin(o.pickup_location, l.location, $2)
      returning o.id`, [riderId, config.DISPATCH_MAX_RADIUS_M],
  );
  return r.rows.map((x) => x.id as string);
}
