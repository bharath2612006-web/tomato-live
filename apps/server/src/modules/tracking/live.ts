import { locationPool, pool, type Db } from '../../db/pool';
import { Coalescer } from '../../lib/coalesce';
import { logger } from '../../lib/logger';
import { channel, redis } from '../../lib/redis';
import { legsBetween } from '../../lib/routing';
import { computeEta, smoothEta, type Eta } from './eta';
import type { Job } from '../dispatch/route-planner';

/** Channels (Redis pub/sub, so every API instance receives every event). */
export const CH = {
  order: (id: string) => channel(`ch:order:${id}`),
  user: (id: string) => channel(`ch:user:${id}`),
  ops: channel('ch:ops'),
  opsLoc: channel('ch:ops:loc'),
  sim: (id: string) => channel(`ch:sim:${id}`),
};
export const orderStreamKey = (id: string) => `xs:order:${id}`;

export type Wire = { id?: string; event: string; data: unknown };

/** Active orders (assigned, not delivered) per rider, with geometry. */
export async function activeOrdersByRider(riderIds: string[], db: Db = pool) {
  const r = await db.query(
    `select a.rider_id, o.id, o.status, o.customer_id, o.restaurant_id, o.accepted_at, rs.prep_minutes,
            ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
            ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
       from rider_assignments a join orders o on o.id=a.order_id join restaurants rs on rs.id=o.restaurant_id
      where a.rider_id = any($1::uuid[]) and a.status='ACTIVE'`, [riderIds],
  );
  const m = new Map<string, any[]>();
  for (const row of r.rows) { const l = m.get(row.rider_id); if (l) l.push(row); else m.set(row.rider_id, [row]); }
  return m;
}
export const activeOrdersFor = async (riderId: string) => (await activeOrdersByRider([riderId])).get(riderId) ?? [];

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

type LiveFix = { lat: number; lng: number; heading: number | null; speed: number | null; recorded_at: string };

const fanOut = new Coalescer<string, LiveFix & { server_time: string }>({
  concurrency: 2,
  batchSize: 200,
  work: publishLocations,
  onError: (err: any, batch) => logger.warn({ err: err?.message, riders: batch.length }, 'location fan-out failed'),
});

/** Called after every applied location ping; if publishing falls behind, viewers get the newest position. */
export const fanOutLocation = (riderId: string, loc: LiveFix) => fanOut.push(riderId, { ...loc, server_time: new Date().toISOString() });
export const fanOutIdle = () => fanOut.idle();

async function publishLocations(batch: Array<[string, LiveFix & { server_time: string }]>) {
  const payloads = batch.map(([rider_id, loc]) => ({ rider_id, ...loc }));
  await Promise.all(payloads.flatMap((p) => [
    redis.set(`loc:${p.rider_id}`, JSON.stringify(p), 'EX', 300),
    redis.publish(CH.opsLoc, JSON.stringify({ event: 'rider_location', data: p })),
  ]));
  const orders = await activeOrdersByRider(batch.map(([id]) => id), locationPool);
  await Promise.all(payloads.flatMap((p) => (orders.get(p.rider_id) ?? []).map(async (o, _i, all) => {
    const ch = CH.order(o.id);
    await redis.publish(ch, JSON.stringify({ event: 'rider_location', data: { order_id: o.id, ...p } }));
    const eta = await etaForOrder(o, { lat: p.lat, lng: p.lng, last_seen: p.server_time }, all);
    await redis.publish(ch, JSON.stringify({ event: 'eta_updated', data: eta }));
  })));
}
