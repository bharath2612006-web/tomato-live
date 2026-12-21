import { pool } from '../../db/pool';
import { redis } from '../../lib/redis';
import { computeEta, smoothEta, type Eta } from './eta';
import type { Job } from '../dispatch/route-planner';

/** Channels (Redis pub/sub, so every API instance receives every event). */
export const CH = {
  order: (id: string) => `ch:order:${id}`,
  user: (id: string) => `ch:user:${id}`,
  ops: 'ch:ops',
  opsLoc: 'ch:ops:loc',
  sim: (id: string) => `ch:sim:${id}`,
};
export const orderStreamKey = (id: string) => `xs:order:${id}`;

export type Wire = { id?: string; event: string; data: unknown };

/** Active orders (assigned, not delivered) for a set of riders, with geometry. */
export async function activeOrdersFor(riderId: string) {
  const r = await pool.query(
    `select o.id, o.status, o.customer_id, o.restaurant_id, o.accepted_at, rs.prep_minutes,
            ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
            ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
       from rider_assignments a join orders o on o.id=a.order_id join restaurants rs on rs.id=o.restaurant_id
      where a.rider_id=$1 and a.status='ACTIVE'`, [riderId],
  );
  return r.rows;
}

export async function etaForOrder(orderRow: any, rider: { lat: number; lng: number; last_seen: string | Date } | null, coRows: any[] = []): Promise<Eta> {
  const co: Job[] = coRows.filter((c) => c.id !== orderRow.id).map((c) => ({
    order_id: c.id, picked: c.status === 'PICKED_UP', pickup: { lat: c.plat, lng: c.plng }, dropoff: { lat: c.dlat, lng: c.dlng },
  }));
  const raw = computeEta({
    order_id: orderRow.id, status: orderRow.status, prep_minutes: orderRow.prep_minutes, accepted_at: orderRow.accepted_at,
    pickup: { lat: orderRow.plat, lng: orderRow.plng }, dropoff: { lat: orderRow.dlat, lng: orderRow.dlng }, rider, co_jobs: co,
  });
  const key = `eta:${orderRow.id}`;
  const prev = await redis.hgetall(key).catch(() => ({} as Record<string, string>));
  const eta = smoothEta(prev.eta_at ?? null, prev.stage ?? null, raw);
  if (eta.eta_at) await redis.multi().hset(key, { eta_at: eta.eta_at, stage: eta.stage }).expire(key, 6 * 3600).exec().catch(() => undefined);
  return eta;
}

/** Called after every applied location ping. */
export async function publishRiderLocation(riderId: string, loc: { lat: number; lng: number; heading: number | null; speed: number | null; recorded_at: string }) {
  const payload = { rider_id: riderId, ...loc, server_time: new Date().toISOString() };
  await redis.set(`loc:${riderId}`, JSON.stringify(payload), 'EX', 300);
  await redis.publish(CH.opsLoc, JSON.stringify({ event: 'rider_location', data: payload }));
  const orders = await activeOrdersFor(riderId);
  for (const o of orders) {
    const eta = await etaForOrder(o, { lat: loc.lat, lng: loc.lng, last_seen: payload.server_time }, orders);
    const ch = CH.order(o.id);
    await redis.publish(ch, JSON.stringify({ event: 'rider_location', data: { order_id: o.id, ...payload } }));
    await redis.publish(ch, JSON.stringify({ event: 'eta_updated', data: eta }));
  }
}
