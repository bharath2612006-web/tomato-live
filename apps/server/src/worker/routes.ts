import { pool } from '../db/pool';
import { redis } from '../lib/redis';
import { planRoute, type Job } from '../modules/dispatch/route-planner';
import { legsBetween, pathThrough } from '../lib/routing';
import { CH } from '../modules/tracking/live';

/** Recompute and persist a rider's stop sequence (derived data for UI/ETA). */
export async function recomputeRoute(riderId: string, announceBatch = false) {
  const loc = (await pool.query(`select ST_Y(location::geometry) lat, ST_X(location::geometry) lng from rider_locations where rider_id=$1`, [riderId])).rows[0];
  const rows = (await pool.query(
    `select o.id, o.status, ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
            ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
       from rider_assignments a join orders o on o.id=a.order_id where a.rider_id=$1 and a.status='ACTIVE'`, [riderId])).rows;
  if (!rows.length || !loc) {
    await pool.query(`delete from rider_routes where rider_id=$1`, [riderId]);
    return null;
  }
  const jobs: Job[] = rows.map((r) => ({ order_id: r.id, picked: r.status === 'PICKED_UP', pickup: { lat: r.plat, lng: r.plng }, dropoff: { lat: r.dlat, lng: r.dlng } }));
  const { leg, basis } = await legsBetween([loc, ...jobs.flatMap((j) => (j.picked ? [j.dropoff] : [j.pickup, j.dropoff]))]);
  const plan = planRoute(loc, jobs, 3, 2, leg);
  const solo = jobs.map((j) => planRoute(loc, [j], 3, 2, leg).total_m);
  const path = basis === 'road_route' ? await pathThrough([loc, ...plan.stops]) : null;
  const geometry = path?.basis === 'road_route' ? path.coordinates : null;
  const batched = jobs.length > 1;
  const extra = batched ? plan.total_m - Math.max(...solo) : 0;
  const saved = batched ? solo.reduce((a, b) => a + b, 0) - plan.total_m : 0;
  await pool.query(
    `insert into rider_routes(rider_id, stops, total_distance_m, batched, extra_distance_m, geometry, basis, updated_at) values ($1,$2,$3,$4,$5,$6,$7, now())
     on conflict (rider_id) do update set stops=excluded.stops, total_distance_m=excluded.total_distance_m, batched=excluded.batched, extra_distance_m=excluded.extra_distance_m, geometry=excluded.geometry, basis=excluded.basis, updated_at=now()`,
    [riderId, JSON.stringify(plan.stops), plan.total_m, batched, extra, geometry && JSON.stringify(geometry), basis],
  );
  const payload = { rider_id: riderId, stops: plan.stops, total_distance_m: plan.total_m, batched, extra_distance_m: extra, saved_distance_m: saved, basis };
  await redis.publish(CH.user(riderId), JSON.stringify({ event: 'route_updated', data: { ...payload, geometry } }));
  if (batched && announceBatch) await redis.publish(CH.ops, JSON.stringify({ event: 'batch_created', data: { ...payload, order_ids: jobs.map((j) => j.order_id) } }));
  return plan;
}
