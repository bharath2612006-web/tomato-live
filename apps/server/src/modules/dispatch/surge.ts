import { cellToBoundary, cellToLatLng, gridDisk } from 'h3-js';
import { pool } from '../../db/pool';
import { redis } from '../../lib/redis';
import { config } from '../../config';
import { zoneOf } from '../../lib/geo';
import { freshSql } from './eligibility';

export type ZoneMetrics = {
  zone: string;
  center: { lat: number; lng: number };
  boundary: Array<[number, number]>;      // [lng, lat] ring for maps
  waiting_orders: number;                  // READY, unassigned
  pending_offers: number;
  available_capacity: number;              // free slots of fresh, online riders
  idle_riders: number;
  arrivals_per_min: number;                // orders created in the zone, last 10 min
  avg_dispatch_delay_s: number | null;     // READY -> assigned, last 15 min
  ratio: number;                           // demand / supply
  level: 'NORMAL' | 'ELEVATED' | 'HIGH';
  radius_m: number;
  explanation: string;
  suggestion?: string;
};

/**
 * Pure: demand/supply ratio -> level and search radius, with an explanation.
 * `pending` (offers that are out) is not demand: each of them already holds a slot that `capacity` no longer
 * contains. If the rider says no, the order is waiting again and the slot is free again.
 */
export function surgeDecision(waiting: number, pending: number, capacity: number, arrivalsPerMin: number) {
  // Demand = orders waiting for a rider + expected arrivals over the next ~2 minutes.
  const demand = waiting + arrivalsPerMin * 2;
  const ratio = Math.round((demand / Math.max(capacity, 1)) * 100) / 100;
  const level: ZoneMetrics['level'] = ratio >= 2 ? 'HIGH' : ratio >= 1 ? 'ELEVATED' : 'NORMAL';
  const base = config.DISPATCH_RADIUS_M;
  const on = config.SURGE_ENABLED;
  const radius = !on || level === 'NORMAL' ? base : level === 'HIGH' ? config.DISPATCH_MAX_RADIUS_M : Math.round((base + config.DISPATCH_MAX_RADIUS_M) / 2);
  const offered = pending ? `; ${pending} more already offered to riders whose slots are held` : '';
  const explanation = `demand ${demand.toFixed(1)} (waiting ${waiting} + ${arrivalsPerMin.toFixed(1)}/min x 2) vs supply ${capacity} free slots -> ratio ${ratio}${offered}; ${!on ? `demand-aware search is switched off: standard ${base} m radius` : level === 'NORMAL' ? `standard ${base} m radius` : `search radius widened to ${radius} m`}. Nearest eligible rider is still chosen.`;
  return { ratio, level, radius, explanation };
}

/** Recomputed every 5 s. If the worker stops, decisions fall back to the standard radius after this long. */
const VALID_FOR_S = 20;

/** Recompute all zone metrics (worker, every few seconds) and cache them in Redis. */
export async function computeZones(): Promise<ZoneMetrics[]> {
  const offline = config.RIDER_OFFLINE_AFTER_SECONDS;
  const [orders, riders, arrivals, delays] = await Promise.all([
    pool.query(`select zone,
        count(*) filter (where o.rider_id is null and not exists (select 1 from dispatch_offers d where d.order_id=o.id and d.status='PENDING')) waiting,
        count(*) filter (where exists (select 1 from dispatch_offers d where d.order_id=o.id and d.status='PENDING')) pending
      from orders o where o.status='READY' and o.rider_id is null and zone is not null group by zone`),
    pool.query(`select ST_Y(l.location::geometry) lat, ST_X(l.location::geometry) lng, r.capacity - r.load free, r.load
      from rider_locations l join riders r on r.id=l.rider_id
      where r.status='ONLINE' and ${freshSql('l', '$1')}`, [offline]),
    pool.query(`select zone, count(*) n from orders where created_at > now() - interval '10 minutes' and zone is not null group by zone`),
    pool.query(`select zone, avg(extract(epoch from assigned_at - ready_at)) s from orders where assigned_at > now() - interval '15 minutes' and updated_at > now() - interval '15 minutes' and zone is not null group by zone`),
  ]);
  const zones = new Map<string, { waiting: number; pending: number; cap: number; idle: number; arr: number; delay: number | null }>();
  const get = (z: string) => {
    let v = zones.get(z);
    if (!v) zones.set(z, (v = { waiting: 0, pending: 0, cap: 0, idle: 0, arr: 0, delay: null }));
    return v;
  };
  for (const r of orders.rows) { const z = get(r.zone); z.waiting = r.waiting; z.pending = r.pending; }
  for (const r of riders.rows) { const z = get(zoneOf({ lat: r.lat, lng: r.lng })); z.cap += r.free; if (r.load === 0) z.idle++; }
  for (const r of arrivals.rows) get(r.zone).arr = r.n / 10;
  for (const r of delays.rows) get(r.zone).delay = Math.round(Number(r.s));

  const out: ZoneMetrics[] = [];
  for (const [zone, v] of zones) {
    // Supply within a zone includes neighbouring cells (riders cross borders quickly).
    const ring = gridDisk(zone, 1);
    const cap = ring.reduce((s, c) => s + (zones.get(c)?.cap ?? 0), 0);
    const d = surgeDecision(v.waiting, v.pending, cap, v.arr);
    const [lat, lng] = cellToLatLng(zone);
    const m: ZoneMetrics = {
      zone, center: { lat, lng }, boundary: cellToBoundary(zone, true) as Array<[number, number]>,
      waiting_orders: v.waiting, pending_offers: v.pending, available_capacity: cap, idle_riders: v.idle,
      arrivals_per_min: Math.round(v.arr * 10) / 10, avg_dispatch_delay_s: v.delay,
      ratio: d.ratio, level: d.level, radius_m: d.radius, explanation: d.explanation,
    };
    out.push(m);
  }
  // Repositioning suggestions: idle riders in calm zones next to hot ones.
  for (const hot of out.filter((z) => z.level === 'HIGH')) {
    const donor = out.filter((z) => z.level === 'NORMAL' && z.idle_riders > 0 && gridDisk(hot.zone, 2).includes(z.zone)).sort((a, b) => b.idle_riders - a.idle_riders)[0];
    if (donor) hot.suggestion = `Move up to ${Math.min(donor.idle_riders, hot.waiting_orders)} idle riders from neighbouring zone ${donor.zone.slice(-5)} (ratio ${donor.ratio}).`;
  }
  const pipe = redis.multi();
  for (const old of await cachedZones()) if (!zones.has(old.zone)) pipe.del(`surge:zone:${old.zone}`);
  pipe.set('surge:zones', JSON.stringify(out), 'EX', VALID_FOR_S);
  for (const z of out) pipe.set(`surge:zone:${z.zone}`, JSON.stringify({ level: z.level, ratio: z.ratio, radius_m: z.radius_m, explanation: z.explanation }), 'EX', VALID_FOR_S);
  await pipe.exec();
  return out;
}

export async function zoneDecision(zone: string | null) {
  const fallback = { level: 'NORMAL' as const, ratio: 0, radius_m: config.DISPATCH_RADIUS_M, explanation: 'no zone metrics; standard radius' };
  if (!config.SURGE_ENABLED || !zone) return fallback;
  try {
    const raw = await redis.get(`surge:zone:${zone}`);
    return raw ? (JSON.parse(raw) as typeof fallback) : fallback;
  } catch {
    return fallback;
  }
}

export async function cachedZones(): Promise<ZoneMetrics[]> {
  const raw = await redis.get('surge:zones').catch(() => null);
  return raw ? JSON.parse(raw) : [];
}
