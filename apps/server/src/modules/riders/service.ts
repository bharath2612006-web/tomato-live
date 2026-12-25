import { z } from 'zod';
import { pool, one, withTx } from '../../db/pool';
import { AppError, notFound } from '../../lib/errors';
import { Lat, Lng, num } from '../../lib/http';
import { emit } from '../../lib/outbox';
import { redis } from '../../lib/redis';
import { locationPings, offersTotal } from '../../lib/metrics';
import { config } from '../../config';
import { enqueueKick } from '../../lib/queues';
import { closePendingOffers } from '../dispatch/capacity';
import { freshSql, positionTimeSql, whyUnavailable } from '../dispatch/eligibility';
import { CH, activeOrdersFor, fanOutLocation } from '../tracking/live';
import { legsBetween, pathThrough } from '../../lib/routing';
import { planRoute } from '../dispatch/route-planner';
import { writeLocation } from './location-writer';

export const LocationBody = z.preprocess(
  (v: any) => {
    if (!v || typeof v !== 'object') return v;
    const ts = v.recorded_at ?? v.timestamp ?? v.ts;
    const at = [v.location, v.coords, v.position].find((x) => x && typeof x === 'object') ?? v;
    return {
      lat: at.lat ?? at.latitude,
      lng: at.lng ?? at.lon ?? at.longitude,
      // Phones send null for what they do not know; that is the same as leaving it out.
      heading: v.heading ?? v.bearing ?? undefined,
      speed: v.speed ?? v.speed_mps ?? undefined,
      accuracy: v.accuracy ?? v.accuracy_m ?? undefined,
      recorded_at: ts,
    };
  },
  z.object({
    lat: Lat,
    lng: Lng,
    heading: num(z.number().min(0).max(360)).optional(),
    speed: num(z.number().min(0).max(100)).optional(),
    accuracy: num(z.number().min(0).max(10_000)).optional(),
    recorded_at: z.union([z.number(), z.string()]).optional(),
  }),
);
export type LocationInput = z.infer<typeof LocationBody>;

const MAX_MS = 8.64e15; // the last moment JavaScript can represent; PostgreSQL reaches further

/** The device's clock as sent, in ms. Checked here because one impossible time would fail a whole batch of pings. */
function deviceTime(v: number | string | undefined, now: number) {
  if (v === undefined) return now;
  let ms: number;
  if (typeof v === 'number') ms = v < 1e12 ? v * 1000 : v;            // seconds or millis
  else ms = /^\d+$/.test(v) ? Number(v) * (v.length <= 10 ? 1000 : 1) : Date.parse(v);
  if (!(ms >= 0 && ms <= MAX_MS)) throw new AppError(400, 'VALIDATION_ERROR', 'recorded_at must be an ISO timestamp or an epoch time in seconds or milliseconds, from 1970 on.');
  return ms;
}

/**
 * One row per rider, GiST-indexed, written in batches (location-writer.ts). Older fixes (by device
 * time) never overwrite newer ones, but still refresh last_seen (server time), because they prove
 * the rider is connected. Only a new fix refreshes position_at, and new orders need both.
 */
export async function ingestLocation(riderId: string, body: LocationInput) {
  const now = Date.now();
  const sent = deviceTime(body.recorded_at, now);
  const recordedAt = Math.min(sent, now + 5_000); // never trust a device clock in the future
  const w = await writeLocation(riderId, {
    lat: body.lat, lng: body.lng, heading: body.heading ?? null, speed: body.speed ?? null, accuracy: body.accuracy ?? null, recordedAt, deviceTime: sent,
  });
  const recent = (t: Date | null) => !!t && (w.lastSeen.getTime() - t.getTime()) / 1000 <= config.RIDER_OFFLINE_AFTER_SECONDS;
  const fresh = recent(w.positionAt);
  const online = w.available && fresh;
  const cameOnline = online && !(recent(w.prevSeen) && recent(w.prevPositionAt));
  locationPings.inc({ result: !w.applied ? 'out_of_order' : w.newFix ? 'applied' : 'repeated' });

  // Fan-out (tracking SSE + ETA) happens off the request path, newest fix per rider.
  if (w.applied && w.newFix) fanOutLocation(riderId, { lat: body.lat, lng: body.lng, heading: body.heading ?? null, speed: body.speed ?? null, recorded_at: new Date(recordedAt).toISOString(), server_time: w.positionAt.toISOString(), seq: w.seq });
  if (cameOnline) enqueueKick(riderId).catch(() => undefined);
  const note = !w.applied ? 'older than the last stored fix; location kept, last_seen refreshed' : fresh ? undefined : 'the same fix as before; send a new position to receive orders';
  return {
    accepted: true, applied: w.applied, online, connected: true, availability: w.available ? 'ONLINE' : 'OFFLINE', gps: fresh ? 'fresh' : 'stale',
    came_online: cameOnline, server_time: w.lastSeen.toISOString(), ...(note ? { note } : {}),
  };
}

export async function setAvailability(riderId: string, online: boolean) {
  const r = await one(`update riders set status=$2 where id=$1 returning id, status`, [riderId, online ? 'ONLINE' : 'OFFLINE']);
  if (!r) throw notFound('Rider');
  await redis.publish(CH.ops, JSON.stringify({ event: 'rider_status', data: { rider_id: riderId, status: r.status } })).catch(() => undefined);
  if (online) enqueueKick(riderId).catch(() => undefined);
  return r;
}

export async function listOffers(riderId: string) {
  const r = await pool.query(
    `select d.id offer_id, d.order_id, d.status, d.distance_m, d.is_batch, d.created_at, d.expires_at,
            greatest(0, extract(epoch from d.expires_at - clock_timestamp()))::float8 seconds_left,
            o.total, rs.name restaurant_name, rs.address restaurant_address,
            ST_Y(o.pickup_location::geometry) pickup_lat, ST_X(o.pickup_location::geometry) pickup_lng,
            ST_Y(o.dropoff_location::geometry) dropoff_lat, ST_X(o.dropoff_location::geometry) dropoff_lng,
            ST_Distance(o.pickup_location, o.dropoff_location)::int trip_m
       from dispatch_offers d join orders o on o.id=d.order_id join restaurants rs on rs.id=o.restaurant_id
      where d.rider_id=$1 and d.status='PENDING' and d.expires_at > clock_timestamp()
      order by d.created_at`, [riderId],
  );
  return r.rows.map((x) => ({
    offer_id: x.offer_id, order_id: x.order_id, status: x.status, expires_at: x.expires_at, seconds_left: Math.round(x.seconds_left * 10) / 10,
    created_at: x.created_at, pickup_distance_m: x.distance_m, trip_distance_m: x.trip_m, batch: x.is_batch, order_total: x.total,
    restaurant: { name: x.restaurant_name, address: x.restaurant_address },
    pickup: { lat: x.pickup_lat, lng: x.pickup_lng }, dropoff: { lat: x.dropoff_lat, lng: x.dropoff_lng },
  }));
}

/**
 * ACCEPT. All checks happen in one transaction after taking locks in the
 * global order (order row -> offer row -> rider row), and the deciding expiry check is part of
 * the UPDATE that accepts, with clock_timestamp() read AFTER the locks are held, so
 * time spent waiting for a lock can never sneak a late acceptance through (INVARIANT 8).
 * A refusal that closes the offer is returned, not thrown, so the clean-up commits before the error is sent.
 */
export async function acceptOffer(riderId: string, offerId: string) {
  const head = await one(`select order_id, rider_id from dispatch_offers where id=$1`, [offerId]);
  if (!head || head.rider_id !== riderId) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found for this rider.');

  type Outcome = { ok: true; already?: boolean; result: any } | { ok: false; status: number; code: string; message: string; details?: object };
  const out: Outcome = await withTx(async (tx) => {
    const o = (await tx.query(`select id, status, rider_id, customer_id, restaurant_id from orders where id=$1 for update`, [head.order_id])).rows[0];
    const off = (await tx.query(
      `select id, status, rider_id, expires_at, (expires_at <= clock_timestamp()) expired, clock_timestamp() db_now from dispatch_offers where id=$1 for update`, [offerId],
    )).rows[0];

    if (off.status === 'ACCEPTED') {
      if (o.rider_id !== riderId) return { ok: false, status: 409, code: 'ORDER_NOT_AVAILABLE', message: 'This order was taken back because your location stopped updating.' };
      return { ok: true, already: true, result: { offer_id: offerId, order_id: o.id, rider_id: riderId, status: 'ACCEPTED' } };
    }
    if (off.status === 'EXPIRED') return { ok: false, status: 409, code: 'OFFER_EXPIRED', message: 'This offer expired before it was accepted.' };
    if (off.status !== 'PENDING') return { ok: false, status: 409, code: 'OFFER_NOT_AVAILABLE', message: `Offer is ${off.status}.` };

    const tooLate = async (): Promise<Outcome> => {
      // Late acceptance: expire it now (release the slot exactly once) and redispatch.
      const closed = await closePendingOffers(tx, o.id, 'EXPIRED', { offerId, onlyExpired: true });
      if (closed.length) {
        await tx.query(`insert into dispatch_events(order_id, rider_id, offer_id, type, details) values ($1,$2,$3,'offer_expired',$4)`, [o.id, riderId, offerId, JSON.stringify({ by: 'late_accept', expires_at: off.expires_at, db_now: off.db_now })]);
        await tx.query(`update orders set next_dispatch_at = clock_timestamp() where id=$1`, [o.id]);
        await emit(tx, { type: 'offer.expired', order_id: o.id, rider_id: riderId, customer_id: o.customer_id, restaurant_id: o.restaurant_id, data: { offer_id: offerId, late_accept: true } });
      }
      return { ok: false, status: 409, code: 'OFFER_EXPIRED', message: 'This offer expired before it was accepted.' };
    };
    if (off.expired) return tooLate();
    if (o.status !== 'READY' || o.rider_id) {
      // Cancelled or otherwise no longer dispatchable (INVARIANT 4).
      await closePendingOffers(tx, o.id, 'CANCELLED', { offerId });
      return { ok: false, status: 409, code: 'ORDER_NOT_AVAILABLE', message: `Order is ${o.status}${o.rider_id ? ' and already assigned' : ''}.` };
    }

    // The rider may have gone offline or silent since the offer was made. The offer is closed as CANCELLED,
    // not REJECTED: they did not refuse the order and may be asked again once they are back.
    const unavailable = await whyUnavailable(tx, riderId);
    if (unavailable) {
      await closePendingOffers(tx, o.id, 'CANCELLED', { offerId });
      await tx.query(`insert into dispatch_events(order_id, rider_id, offer_id, type, details) values ($1,$2,$3,'offer_cancelled',$4)`, [o.id, riderId, offerId, JSON.stringify({ by: 'accept', reason: unavailable })]);
      await tx.query(`update orders set next_dispatch_at = clock_timestamp() where id=$1`, [o.id]);
      await emit(tx, { type: 'offer.cancelled', order_id: o.id, rider_id: riderId, data: { offer_id: offerId, reason: `rider_${unavailable}`, redispatch: true } });
      return {
        ok: false, status: 409, code: 'RIDER_NOT_AVAILABLE', details: { reason: unavailable },
        message: unavailable === 'offline' ? 'You are offline. Go online to accept orders.' : `No location received for over ${config.RIDER_OFFLINE_AFTER_SECONDS} seconds. Send your location to accept orders.`,
      };
    }

    // Convert the reservation into an assignment (load unchanged).
    // The deadline is judged and recorded with ONE clock reading, taken while both locks are held:
    // an accept landing exactly on expires_at is either in time or late, never both.
    const accepted = await tx.query(
      `with t as materialized (select clock_timestamp() as now)
       update dispatch_offers d set status='ACCEPTED', responded_at=t.now from t
        where d.id=$1 and d.status='PENDING' and d.expires_at > t.now`, [offerId]);
    if (!accepted.rowCount) return tooLate();
    const a = (await tx.query(`insert into rider_assignments(order_id, rider_id, offer_id) values ($1,$2,$3) returning id, created_at`, [o.id, riderId, offerId])).rows[0];
    await tx.query(`update orders set rider_id=$2, assigned_at=clock_timestamp(), next_dispatch_at=null, updated_at=clock_timestamp() where id=$1`, [o.id, riderId]);
    await tx.query(`insert into dispatch_events(order_id, rider_id, offer_id, type) values ($1,$2,$3,'offer_accepted')`, [o.id, riderId, offerId]);
    const rider = (await tx.query(`select u.name, r.vehicle, u.phone from riders r join users u on u.id=r.id where r.id=$1`, [riderId])).rows[0];
    await emit(tx, {
      type: 'order.assigned', order_id: o.id, rider_id: riderId, customer_id: o.customer_id, restaurant_id: o.restaurant_id,
      data: { offer_id: offerId, assignment_id: a.id, rider: { id: riderId, name: rider?.name, vehicle: rider?.vehicle } },
    });
    return { ok: true, result: { offer_id: offerId, order_id: o.id, rider_id: riderId, assignment_id: a.id, status: 'ACCEPTED', assigned_at: a.created_at } };
  });

  if (!out.ok) {
    offersTotal.inc({ outcome: out.code === 'OFFER_EXPIRED' ? 'late_accept' : 'accept_rejected' });
    throw new AppError(out.status, out.code, out.message, { offer_id: offerId, ...out.details });
  }
  if (!out.already) offersTotal.inc({ outcome: 'accepted' });
  return { ...out.result, idempotent_replay: !!out.already };
}

export async function rejectOffer(riderId: string, offerId: string, reason?: string) {
  const head = await one(`select order_id, rider_id from dispatch_offers where id=$1`, [offerId]);
  if (!head || head.rider_id !== riderId) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found for this rider.');
  const res = await withTx(async (tx) => {
    const o = (await tx.query(`select id, customer_id, restaurant_id from orders where id=$1 for update`, [head.order_id])).rows[0];
    const closed = await closePendingOffers(tx, o.id, 'REJECTED', { offerId });
    if (!closed.length) return false;
    await tx.query(`insert into dispatch_events(order_id, rider_id, offer_id, type, details) values ($1,$2,$3,'offer_rejected',$4)`, [o.id, riderId, offerId, JSON.stringify({ reason: reason ?? null })]);
    await tx.query(`update orders set next_dispatch_at = clock_timestamp() where id=$1 and status='READY' and rider_id is null`, [o.id]);
    await emit(tx, { type: 'offer.rejected', order_id: o.id, rider_id: riderId, customer_id: o.customer_id, restaurant_id: o.restaurant_id, data: { offer_id: offerId } });
    return true;
  });
  if (!res) throw new AppError(409, 'OFFER_NOT_AVAILABLE', 'Offer is no longer pending.');
  offersTotal.inc({ outcome: 'rejected' });
  return { offer_id: offerId, status: 'REJECTED' };
}

export async function riderProfile(riderId: string) {
  const r = await one(
    `select r.id, u.name, u.phone, r.capacity, r.load, r.vehicle, r.status,
            ST_Y(l.location::geometry) lat, ST_X(l.location::geometry) lng, l.heading, l.last_seen, ${positionTimeSql('l')} position_at, l.recorded_at,
            (l.last_seen > clock_timestamp() - make_interval(secs => $2)) connected, ${freshSql('l', '$2')} fresh
       from riders r join users u on u.id=r.id left join rider_locations l on l.rider_id=r.id where r.id=$1`,
    [riderId, config.RIDER_OFFLINE_AFTER_SECONDS],
  );
  if (!r) throw notFound('Rider');
  const active = (await pool.query(
    `select o.id, o.status, o.total, rs.name restaurant_name, o.dropoff_address,
            ST_Y(o.pickup_location::geometry) pickup_lat, ST_X(o.pickup_location::geometry) pickup_lng,
            ST_Y(o.dropoff_location::geometry) dropoff_lat, ST_X(o.dropoff_location::geometry) dropoff_lng, a.created_at assigned_at
       from rider_assignments a join orders o on o.id=a.order_id join restaurants rs on rs.id=o.restaurant_id
      where a.rider_id=$1 and a.status='ACTIVE' order by a.created_at`, [riderId],
  )).rows;
  const stats = await one(`select count(*) delivered, count(*) filter (where released_at > now() - interval '24 hours') delivered_today from rider_assignments where rider_id=$1 and status='COMPLETED'`, [riderId]);
  const route = await one(`select stops, total_distance_m, batched, extra_distance_m, basis, geometry, updated_at from rider_routes where rider_id=$1`, [riderId]);
  return {
    id: r.id, name: r.name, capacity: r.capacity, load: r.load, vehicle: r.vehicle, availability: r.status,
    online: r.status === 'ONLINE' && !!r.fresh, connected: !!r.connected, gps: r.lat == null ? 'unknown' : r.fresh ? 'fresh' : 'stale',
    location: r.lat != null ? { lat: r.lat, lng: r.lng, heading: r.heading, last_seen: r.last_seen, position_at: r.position_at, recorded_at: r.recorded_at } : null,
    active_orders: active.map((a) => ({ id: a.id, status: a.status, total: a.total, restaurant_name: a.restaurant_name, dropoff_address: a.dropoff_address, pickup: { lat: a.pickup_lat, lng: a.pickup_lng }, dropoff: { lat: a.dropoff_lat, lng: a.dropoff_lng }, assigned_at: a.assigned_at })),
    route: route ?? null,
    stats: { delivered: stats?.delivered ?? 0, delivered_today: stats?.delivered_today ?? 0 },
  };
}

/** Directions to the rider's next stop: the same stop sequence the ETA is computed from. */
export async function navigation(riderId: string) {
  const loc = await one(`select ST_Y(location::geometry) lat, ST_X(location::geometry) lng from rider_locations where rider_id=$1`, [riderId]);
  const jobs = (await activeOrdersFor(riderId)).map((o) => ({ order_id: o.id as string, picked: o.status === 'PICKED_UP', pickup: { lat: o.plat, lng: o.plng }, dropoff: { lat: o.dlat, lng: o.dlng } }));
  if (!loc || !jobs.length) return { next_stop: null, path: null };
  const { leg } = await legsBetween([loc, ...jobs.flatMap((j) => (j.picked ? [j.dropoff] : [j.pickup, j.dropoff]))] as Array<{ lat: number; lng: number }>);
  const stop = planRoute(loc as { lat: number; lng: number }, jobs, 3, 2, leg).stops[0]!;
  return { next_stop: { order_id: stop.order_id, kind: stop.kind, lat: stop.lat, lng: stop.lng }, path: await pathThrough([loc as { lat: number; lng: number }, stop]) };
}
