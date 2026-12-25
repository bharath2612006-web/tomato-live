import { locationPool, pool, type Db } from '../../db/pool';
import { Coalescer } from '../../lib/coalesce';
import { logger } from '../../lib/logger';
import { channel, redis } from '../../lib/redis';
import { legsBetween } from '../../lib/routing';
import { computeEta, smoothEta, type Eta } from './eta';
import type { Job } from '../dispatch/route-planner';
import type { Wire } from './order-feed';

/** Channels (Redis pub/sub, so every API instance receives every event). */
export const CH = {
  order: (id: string) => channel(`ch:order:${id}`),
  user: (id: string) => channel(`ch:user:${id}`),
  ops: channel('ch:ops'),
  opsLoc: channel('ch:ops:loc'),
  sim: (id: string) => channel(`ch:sim:${id}`),
};
export const orderStreamKey = (id: string) => `xs:order:${id}`;

export const publishToOrder = (orderId: string, w: Wire) => redis.publish(CH.order(orderId), JSON.stringify(w));
/** The newest event of order `o`: the version of whatever is read in the same statement or transaction. */
export const orderSeqSql = `(select coalesce(max(x.id), 0) from outbox x where x.aggregate_id = o.id)`;

/** Active orders (assigned, not delivered) per rider, with geometry. */
export async function activeOrdersByRider(riderIds: string[], db: Db = pool) {
  const r = await db.query(
    `select a.rider_id, o.id, ${orderSeqSql} seq, o.status, o.customer_id, o.restaurant_id, o.accepted_at, rs.prep_minutes,
            ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
            ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
       from rider_assignments a join orders o on o.id=a.order_id join restaurants rs on rs.id=o.restaurant_id
      where a.rider_id = any($1::uuid[]) and a.status='ACTIVE'`, [riderIds],
  );
  const m = new Map<string, any[]>();
  for (const row of r.rows) { const l = m.get(row.rider_id); if (l) l.push(row); else m.set(row.rider_id, [row]); }
  return m;
}
export const activeOrdersFor = async (riderId: string, db: Db = pool) => (await activeOrdersByRider([riderId], db)).get(riderId) ?? [];

export async function etaForOrder(orderRow: any, rider: { lat: number; lng: number; last_seen: string | Date } | null, coRows: any[] = []): Promise<Eta> {
  const co: Job[] = coRows.filter((c) => c.id !== orderRow.id).map((c) => ({
    order_id: c.id, picked: c.status === 'PICKED_UP', pickup: { lat: c.plat, lng: c.plng }, dropoff: { lat: c.dlat, lng: c.dlng },
  }));
  const pickup = { lat: orderRow.plat, lng: orderRow.plng }, dropoff = { lat: orderRow.dlat, lng: orderRow.dlng };
  const finished = orderRow.status === 'DELIVERED' || orderRow.status === 'CANCELLED' || orderRow.status === 'PLACED';
  const legs = finished ? undefined : await legsBetween([
    ...(rider ? [{ lat: rider.lat, lng: rider.lng }] : []),
    ...(orderRow.status === 'PICKED_UP' ? [] : [pickup]), dropoff,
    ...co.flatMap((c) => (c.picked ? [c.dropoff] : [c.pickup, c.dropoff])),
  ]);
  const raw = computeEta({
    order_id: orderRow.id, status: orderRow.status, prep_minutes: orderRow.prep_minutes, accepted_at: orderRow.accepted_at,
    pickup, dropoff, rider, co_jobs: co, legs,
  });
  const key = `eta:${orderRow.id}`;
  const prev = await redis.hgetall(key).catch(() => ({} as Record<string, string>));
  const eta = smoothEta(prev.eta_at ?? null, prev.stage ?? null, raw);
  if (eta.eta_at) await redis.multi().hset(key, { eta_at: eta.eta_at, stage: eta.stage }).expire(key, 6 * 3600).exec().catch(() => undefined);
  return eta;
}

/** seq: the order in which the database stored a rider's positions, the same for all API instances. */
export type LiveFix = { lat: number; lng: number; heading: number | null; speed: number | null; recorded_at: string; server_time: string; seq: number };

const fanOut = new Coalescer<string, LiveFix>({
  concurrency: 2,
  batchSize: 200,
  work: publishLocations,
  onError: (err: any, batch) => logger.warn({ err: err?.message, riders: batch.length }, 'location fan-out failed'),
});

/** Called after every new position; if publishing falls behind, viewers get the newest one. */
export const fanOutLocation = (riderId: string, loc: LiveFix) => fanOut.push(riderId, loc);
export const fanOutIdle = () => fanOut.idle();

// Remember and announce a position only if no API instance has announced a newer one. One script, so nothing
// can happen between the check and the publish.
const ANNOUNCE = `
local cur = redis.call('get', KEYS[1])
if cur and (cjson.decode(cur).seq or 0) >= tonumber(ARGV[1]) then return 0 end
redis.call('set', KEYS[1], ARGV[2], 'EX', 300)
redis.call('publish', ARGV[3], ARGV[4])
return 1`;

export async function publishLocations(all: Array<[string, LiveFix]>) {
  const newest = await Promise.all(all.map(([rider_id, loc]) => {
    const p = { rider_id, ...loc };
    return redis.eval(ANNOUNCE, 1, `loc:${rider_id}`, loc.seq, JSON.stringify(p), CH.opsLoc, JSON.stringify({ event: 'rider_location', data: p }));
  }));
  const batch = all.filter((_, i) => newest[i] === 1);
  if (!batch.length) return;
  const payloads = batch.map(([rider_id, loc]) => ({ rider_id, ...loc }));
  const orders = await activeOrdersByRider(batch.map(([id]) => id), locationPool);
  await Promise.all(payloads.flatMap((p) => (orders.get(p.rider_id) ?? []).map(async (o, _i, all) => {
    const from = { order_seq: o.seq, fix: p.seq };
    await publishToOrder(o.id, { ...from, event: 'rider_location', data: { order_id: o.id, ...p } });
    const eta = await etaForOrder(o, { lat: p.lat, lng: p.lng, last_seen: p.server_time }, all);
    await publishToOrder(o.id, { ...from, event: 'eta_updated', data: eta });
  })));
}
