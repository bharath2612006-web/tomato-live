import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { pool } from '../../src/db/pool';
import { redis } from '../../src/lib/redis';
import { cachedZones, computeZones, zoneDecision } from '../../src/modules/dispatch/surge';
import { api, actors, dispatch, expectStatus, invariantsOk, readyOrder, uniqueCenter } from '../helpers';

const KM = 1 / 111.2; // degrees of latitude
type Area = { lat: number; lng: number };
let near: Area;
let a: Awaited<ReturnType<typeof actors>>;
beforeEach(async () => { near = uniqueCenter(); a = await actors({ customers: 1, near, radius_m: 100 }); });
afterEach(async () => { await redis.del('surge:zones'); await invariantsOk(); });
/** A rider this far north of the area. */
async function riderAt(km: number, capacity = 1) {
  const at = { lat: near.lat + km * KM, lng: near.lng };
  const r = (await actors({ riders: 1, near: at, capacity })).riders[0]!;
  expectStatus(await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: at }), 202);
  return r;
}
const ready = () => readyOrder(a.customers[0]!, a.restaurants[0]!);
const zoneOfOrder = async (id: string) => (await pool.query(`select zone from orders where id=$1`, [id])).rows[0].zone as string;
const metrics = async (id: string) => { const z = await zoneOfOrder(id); return (await computeZones()).find((x) => x.zone === z)!; };
const offerOf = async (id: string) => (await pool.query(`select rider_id, decision from dispatch_offers where order_id=$1 order by created_at desc limit 1`, [id])).rows[0];

describe('demand-aware search', () => {
  it('normal demand: the standard radius, and the nearest rider', async () => {
    const [far, close] = [await riderAt(2), await riderAt(0.5)];
    for (let i = 0; i < 3; i++) await riderAt(1);
    const o = await ready();
    expect(await metrics(o.id)).toMatchObject({ level: 'NORMAL', radius_m: config.DISPATCH_RADIUS_M, waiting_orders: 1, pending_offers: 0, available_capacity: 5 });
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: close.id });
    expect((await offerOf(o.id)).decision).toMatchObject({ radius_m: config.DISPATCH_RADIUS_M, surge: { level: 'NORMAL' } });
    expect(far.id).not.toBe(close.id);
  });

  it('elevated demand: a rider outside the normal radius is found, and the offer says why', async () => {
    const rider = await riderAt(6.2);
    const o = await ready();
    expect(await dispatch(o.id)).toMatchObject({ result: 'no_rider', radius_m: config.DISPATCH_RADIUS_M }); // no metrics yet
    expect(await metrics(o.id)).toMatchObject({ level: 'ELEVATED', available_capacity: 0 });
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: rider.id });
    expect((await offerOf(o.id)).decision).toMatchObject({ radius_m: 7000, surge: { level: 'ELEVATED', explanation: expect.stringContaining('widened to 7000 m') } });
  });

  it('high demand: the widest radius, still nearest first', async () => {
    const [farthest, nearer] = [await riderAt(8.4), await riderAt(6)];
    const orders = [await ready(), await ready(), await ready()];
    expect(await metrics(orders[0]!.id)).toMatchObject({ level: 'HIGH', radius_m: config.DISPATCH_MAX_RADIUS_M, waiting_orders: 3 });
    expect(await dispatch(orders[0]!.id)).toMatchObject({ rider_id: nearer.id });
    expect(await dispatch(orders[1]!.id)).toMatchObject({ rider_id: farthest.id });
    expect((await dispatch(orders[2]!.id)).result).toBe('no_rider'); // both are full: waiting, never overloaded
  });

  it('shortage: orders wait as READY and the one waiting longest is taken first when a rider appears', async () => {
    const orders = [await ready(), await ready()];
    await metrics(orders[0]!.id);
    for (const o of orders) expect((await dispatch(o.id)).result).toBe('no_rider');
    for (const o of orders) expect((await api('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token })).body.status).toBe('READY');
    await riderAt(1);
    await pool.query(`update orders set next_dispatch_at = now() where id = any($1::uuid[])`, [orders.map((o) => o.id)]);
    const { dueOrders } = await import('../../src/modules/dispatch/engine');
    const due = (await dueOrders()).filter((id) => orders.some((o) => o.id === id));
    expect(due).toEqual(orders.map((o) => o.id));
    expect((await dispatch(due[0]!)).result).toBe('offered');
    expect((await dispatch(due[1]!)).result).toBe('no_rider');
  });

  it('an offer that is out holds its rider\'s slot, so it does not also count as demand', async () => {
    for (let i = 0; i < 4; i++) await riderAt(0.5 + i * 0.1);
    const orders = [await ready(), await ready(), await ready()];
    for (const o of orders) expect((await dispatch(o.id)).result).toBe('offered');
    // Four riders, three being asked, nobody waiting: one free slot is enough.
    expect(await metrics(orders[0]!.id)).toMatchObject({ waiting_orders: 0, pending_offers: 3, available_capacity: 1, level: 'NORMAL' });
  });

  it('supply counts free slots of riders in neighbouring cells, but not silent or offline ones', async () => {
    const o = await ready();
    await riderAt(2.2, 3); // next cell
    const [silent, off] = [await riderAt(0.3), await riderAt(0.4)];
    await pool.query(`update rider_locations set last_seen = now() - interval '2 minutes', position_at = now() - interval '2 minutes' where rider_id=$1`, [silent.id]);
    expectStatus(await api('POST', `/api/riders/${off.id}/availability`, { token: off.token, body: { online: false } }), 200);
    expect(await metrics(o.id)).toMatchObject({ available_capacity: 3 });
  });

  it('old metrics are not used: they expire within seconds of the worker falling silent', async () => {
    const o = await ready();
    await ready(); await ready();
    await metrics(o.id);
    const zone = await zoneOfOrder(o.id);
    expect((await zoneDecision(zone)).level).toBe('HIGH');
    expect(await redis.ttl(`surge:zone:${zone}`)).toBeLessThanOrEqual(20); // recomputed every 5 s
    await redis.del(`surge:zone:${zone}`);
    expect(await zoneDecision(zone)).toMatchObject({ level: 'NORMAL', radius_m: config.DISPATCH_RADIUS_M });
  });

  it('a zone that has calmed down goes back to the standard radius at once', async () => {
    const orders = [await ready(), await ready(), await ready()];
    expect((await metrics(orders[0]!.id)).level).toBe('HIGH');
    const zone = await zoneOfOrder(orders[0]!.id);
    for (let i = 0; i < 6; i++) await riderAt(0.5 + i * 0.1);
    for (const o of orders) expect((await dispatch(o.id)).result).toBe('offered');
    await computeZones();
    expect(await zoneDecision(zone)).toMatchObject({ level: 'NORMAL', radius_m: config.DISPATCH_RADIUS_M });
    // A zone with nothing left in it disappears from the metrics; its old decision must go too.
    await redis.set('surge:zone:gone', JSON.stringify({ level: 'HIGH', ratio: 9, radius_m: 9000, explanation: 'old' }), 'EX', 20);
    await redis.set('surge:zones', JSON.stringify([{ zone: 'gone' }]), 'EX', 20);
    await computeZones();
    expect((await zoneDecision('gone')).level).toBe('NORMAL');
  });

  it('switched off: the standard radius always applies, and operations are not told otherwise', async () => {
    await riderAt(6.2);
    const o = await ready();
    await ready(); await ready();
    config.SURGE_ENABLED = false;
    try {
      expect(await metrics(o.id)).toMatchObject({ radius_m: config.DISPATCH_RADIUS_M, explanation: expect.stringMatching(/switched off/) });
      expect((await cachedZones()).length).toBeGreaterThan(0);
      expect((await dispatch(o.id)).result).toBe('no_rider');
    } finally { config.SURGE_ENABLED = true; }
  });
});
