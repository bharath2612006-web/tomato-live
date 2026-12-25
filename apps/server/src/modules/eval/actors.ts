import { randomUUID } from 'node:crypto';
import { withTx } from '../../db/pool';
import { config } from '../../config';
import { jitter, type LatLng } from '../../lib/geo';
import { signToken } from '../auth/auth';

const DISHES = [
  ['Masala Dosa', 12000], ['Paneer Butter Masala', 26000], ['Chicken Biryani', 32000], ['Veg Thali', 22000],
  ['Filter Coffee', 4500], ['Margherita Pizza', 29000], ['Hakka Noodles', 19000], ['Gulab Jamun', 9000],
] as const;

/** Restaurants stand at `near`, because the search for riders starts there: "near" is then where the food is. */
const RESTAURANTS_WITHIN_M = 150;

/**
 * Bulk-create actors with one transaction and multi-row inserts (fast enough
 * for hundreds of actors). Used by /api/eval/actors and the simulator. A radius_m spreads all of them over that area;
 * without one, restaurants are at `near` and riders and customers within 2 km.
 */
export async function createActors(o: { riders: number; restaurants: number; customers: number; near: LatLng; rider_capacity: number; radius_m?: number; tag: string }) {
  const radius = o.radius_m ?? 2000;
  const mk = (n: number, role: string, prefix: string, within = radius) => Array.from({ length: n }, (_, i) => ({ id: randomUUID(), role, name: `${prefix} ${i + 1}`, p: jitter(o.near, within) }));
  const riders = mk(o.riders, 'RIDER', 'Rider');
  const restaurants = mk(o.restaurants, 'RESTAURANT', 'Kitchen', o.radius_m ?? RESTAURANTS_WITHIN_M);
  const customers = mk(o.customers, 'CUSTOMER', 'Customer');
  const all = [...riders, ...restaurants, ...customers];

  await withTx(async (tx) => {
    if (!all.length) return;
    await tx.query(
      `insert into users(id, role, name, tag) select * from unnest($1::uuid[], $2::text[], $3::text[], $4::text[])`,
      [all.map((a) => a.id), all.map((a) => a.role), all.map((a) => a.name), all.map(() => o.tag)],
    );
    if (riders.length) {
      await tx.query(`insert into riders(id, capacity) select unnest($1::uuid[]), $2`, [riders.map((r) => r.id), o.rider_capacity]);
      // Fresh location so riders are dispatchable before their first ping.
      await tx.query(
        `insert into rider_locations(rider_id, location, recorded_at, last_seen)
         select id, ST_SetSRID(ST_MakePoint(lng, lat),4326)::geography, clock_timestamp(), clock_timestamp()
           from unnest($1::uuid[], $2::float8[], $3::float8[]) as t(id, lng, lat)`,
        [riders.map((r) => r.id), riders.map((r) => r.p.lng), riders.map((r) => r.p.lat)],
      );
    }
    if (restaurants.length) {
      await tx.query(
        `insert into restaurants(id, name, cuisine, address, prep_minutes, location)
         select id, name, 'Test kitchen', 'Near ' || round(lat::numeric,4) || ',' || round(lng::numeric,4), 12, ST_SetSRID(ST_MakePoint(lng, lat),4326)::geography
           from unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[]) as t(id, name, lng, lat)`,
        [restaurants.map((r) => r.id), restaurants.map((r) => r.name), restaurants.map((r) => r.p.lng), restaurants.map((r) => r.p.lat)],
      );
      const rid: string[] = [], name: string[] = [], price: number[] = [], sort: number[] = [];
      for (const r of restaurants) DISHES.forEach(([n, p], i) => { rid.push(r.id); name.push(n); price.push(p); sort.push(i); });
      await tx.query(`insert into menu_items(restaurant_id, name, price, sort_order, category) select a, b, c, d, 'Mains' from unnest($1::uuid[], $2::text[], $3::int[], $4::int[]) as t(a,b,c,d)`, [rid, name, price, sort]);
    }
    if (customers.length) {
      await tx.query(
        `insert into customers(id, address, location)
         select id, 'Test address ' || name, ST_SetSRID(ST_MakePoint(lng, lat),4326)::geography
           from unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[]) as t(id, name, lng, lat)`,
        [customers.map((c) => c.id), customers.map((c) => c.name), customers.map((c) => c.p.lng), customers.map((c) => c.p.lat)],
      );
    }
  });

  const ttl = config.EVAL_TOKEN_TTL_SECONDS;
  return {
    riders: await Promise.all(riders.map(async (r) => ({ id: r.id, token: await signToken({ id: r.id, role: 'RIDER' }, ttl), capacity: o.rider_capacity, location: r.p }))),
    restaurants: await Promise.all(restaurants.map(async (r) => ({ id: r.id, token: await signToken({ id: r.id, role: 'RESTAURANT' }, ttl), location: r.p }))),
    customers: await Promise.all(customers.map(async (c) => ({ id: c.id, token: await signToken({ id: c.id, role: 'CUSTOMER' }, ttl), location: c.p }))),
  };
}
