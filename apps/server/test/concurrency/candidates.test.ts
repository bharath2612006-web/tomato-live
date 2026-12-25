import { afterEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { config } from '../../src/config';
import { dispatchOrder } from '../../src/modules/dispatch/engine';
import { checkBatch, type Job } from '../../src/modules/dispatch/route-planner';
import { api, actors, dispatch, expectStatus, invariantsOk, readyOrder, riderLoad, uniqueCenter } from '../helpers';

afterEach(async () => { await invariantsOk(); });

type P = { lat: number; lng: number };
const north = (p: P, m: number): P => ({ lat: p.lat + m / 111_320, lng: p.lng });
const decision = async (orderId: string) => (await pool.query(`select rider_id, is_batch, decision from dispatch_offers where order_id=$1 and status='PENDING'`, [orderId])).rows[0];
const moveTo = async (r: { id: string; token: string }, p: P) => expectStatus(await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: p }), 202);

async function kitchen(riders: number, capacity = 2) {
  const a = await actors({ riders, capacity, near: uniqueCenter(), radius_m: 200 });
  const rest = a.restaurants[0]!;
  const at = (await api('GET', `/api/restaurants/${rest.id}`)).body as P;
  const order = (dropoff: P) => readyOrder(a.customers[0]!, rest, { dropoff });
  return { a, at, order };
}
/** What a committed dispatch leaves behind, written inside `c`'s open transaction. */
const reserve = async (c: { query: typeof pool.query }, orderId: string, riderId: string) => {
  await c.query(`update riders set load = load + 1 where id=$1`, [riderId]);
  await c.query(`insert into dispatch_offers(order_id, rider_id, expires_at) values ($1,$2, clock_timestamp() + interval '30 seconds')`, [orderId, riderId]);
};

describe('batching is judged against what the rider holds when the slot is taken', () => {
  /** Dispatch `second` while another worker is giving `first` to the nearest rider and has not committed yet. */
  async function overtaken(k: Awaited<ReturnType<typeof kitchen>>, firstDrop: P, secondDrop: P) {
    const near = k.a.riders[0]!;
    await moveTo(near, north(k.at, 100));
    const first = await k.order(firstDrop), second = await k.order(secondDrop);
    const c = await pool.connect();
    try {
      await c.query('begin');
      await reserve(c as any, first.id, near.id);
      const p = dispatchOrder(second.id, 'race');       // sees the nearest rider as idle, then waits for the row
      await new Promise((r) => setTimeout(r, 150));
      await c.query('commit');
      return { near, result: await p, offer: await decision(second.id) };
    } finally { c.release(); }
  }

  it('goes to the idle rider when the nearest one just took an order in the other direction', async () => {
    const k = await kitchen(2);
    await moveTo(k.a.riders[1]!, north(k.at, 2500));
    const x = await overtaken(k, north(k.at, 7000), north(k.at, -7000));
    expect(x.result).toMatchObject({ result: 'offered', rider_id: k.a.riders[1]!.id, batch: false });
    expect(x.offer.decision.tier).toBe('idle');
    expect(await riderLoad(x.near.id)).toBe(1);
  });

  it('batches when the order the rider just took goes the same way, and says so', async () => {
    const k = await kitchen(1);
    const x = await overtaken(k, north(k.at, 3000), north(k.at, 3200));
    expect(x.result).toMatchObject({ result: 'offered', rider_id: x.near.id, batch: true });
    expect(x.offer).toMatchObject({ is_batch: true, decision: { tier: 'batch_compatible' } });
  });

  it('uses the last free slot of an incompatible rider only when nobody else is in range, and says so', async () => {
    const k = await kitchen(1);
    const x = await overtaken(k, north(k.at, 7000), north(k.at, -7000));
    expect(x.result).toMatchObject({ result: 'offered', rider_id: x.near.id, batch: false });
    expect(x.offer.decision).toMatchObject({ tier: 'capacity_fallback', batch: { compatible: false } });
  });

  it('holds no lock on a rider it could not use while it waits for the next one', async () => {
    const k = await kitchen(2, 1);
    const [near, far] = k.a.riders as [typeof k.a.riders[number], typeof k.a.riders[number]];
    await moveTo(near, north(k.at, 100));
    await moveTo(far, north(k.at, 1500));
    const first = await k.order(north(k.at, 3000)), second = await k.order(north(k.at, 3000));
    const [c1, c2] = [await pool.connect(), await pool.connect()];
    try {
      await c1.query('begin');
      await reserve(c1 as any, first.id, near.id);      // fills the nearest rider
      await c2.query('begin');
      await c2.query('select 1 from riders where id=$1 for update', [far.id]);
      const p = dispatchOrder(second.id, 'race');       // waits for the nearest rider
      await new Promise((r) => setTimeout(r, 150));
      await c1.query('commit');                         // full now, so the dispatch moves on and waits for the other one
      await new Promise((r) => setTimeout(r, 150));
      await expect(pool.query('select 1 from riders where id=$1 for update nowait', [near.id])).resolves.toMatchObject({ rowCount: 1 });
      await c2.query('commit');
      expect(await p).toMatchObject({ result: 'offered', rider_id: far.id });
    } finally {
      await c1.query('rollback').finally(() => c1.release());
      await c2.query('rollback').finally(() => c2.release());
    }
  });

  it('parallel dispatch: every second order on a rider is labelled with the truth', async () => {
    const k = await kitchen(5);
    for (const [i, r] of k.a.riders.entries()) await moveTo(r, north(k.at, 100 + i * 150));
    const drops = Array.from({ length: 10 }, (_, i) => north(k.at, (i % 2 ? -1 : 1) * (3000 + i * 300)));
    const orders = [];
    for (const d of drops) orders.push(await k.order(d));
    const res = await Promise.all(orders.map((o) => dispatchOrder(o.id, 'parallel')));
    expect(res.every((r) => r.result === 'offered')).toBe(true);
    const rows = (await pool.query(
      `select d.rider_id, d.decision, d.is_batch, o.id, ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng, ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng,
              ST_Y(l.location::geometry) lat, ST_X(l.location::geometry) lng
         from dispatch_offers d join orders o on o.id=d.order_id join rider_locations l on l.rider_id=d.rider_id
        where d.order_id = any($1::uuid[]) order by d.created_at`, [orders.map((o) => o.id)])).rows;
    const held = new Map<string, Job[]>();
    for (const r of rows) {
      const job: Job = { order_id: r.id, picked: false, pickup: { lat: r.plat, lng: r.plng }, dropoff: { lat: r.dlat, lng: r.dlng } };
      const before = held.get(r.rider_id) ?? [];
      const fits = before.length ? checkBatch({ lat: r.lat, lng: r.lng }, before, job, { maxDetourM: config.BATCH_MAX_DETOUR_M, maxPickupGapM: config.BATCH_MAX_PICKUP_GAP_M, maxDelayMin: config.BATCH_MAX_DELAY_MIN }).compatible : null;
      expect(r.decision.tier).toBe(fits == null ? 'idle' : fits ? 'batch_compatible' : 'capacity_fallback');
      expect(r.is_batch).toBe(fits === true);
      held.set(r.rider_id, [...before, job]);
    }
    expect([...held.values()].map((j) => j.length)).toEqual([2, 2, 2, 2, 2]);
  });
});

describe('the search does not stop at the 20 nearest riders', () => {
  it('finds an idle rider behind more than 20 busy riders whose route does not fit', async () => {
    const k = await kitchen(27);
    const idle = k.a.riders[26]!;
    await Promise.all(k.a.riders.slice(0, 26).map((r, i) => moveTo(r, north(k.at, 50 + i * 20))));
    await moveTo(idle, north(k.at, 3000));
    const held = await Promise.all(k.a.riders.slice(0, 26).map(() => k.order(north(k.at, 7000))));
    for (const [i, o] of held.entries()) await reserve(pool as any, o.id, k.a.riders[i]!.id);
    const o = await k.order(north(k.at, -7000));
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: idle.id });
    expect((await decision(o.id)).decision).toMatchObject({ tier: 'idle', candidates_considered: 27 });
  });

  it('still prefers the nearest rider, and the nearest busy one when nobody is idle', async () => {
    const k = await kitchen(24);
    await Promise.all(k.a.riders.map((r, i) => moveTo(r, north(k.at, 50 + (23 - i) * 40)))); // the last created is the nearest
    const near = k.a.riders[23]!;
    const o1 = await k.order(north(k.at, 7000));
    expect(await dispatch(o1.id)).toMatchObject({ result: 'offered', rider_id: near.id });
    const held = await Promise.all(k.a.riders.slice(0, 23).map(() => k.order(north(k.at, 7000))));
    for (const [i, o] of held.entries()) await reserve(pool as any, o.id, k.a.riders[i]!.id);
    const o2 = await k.order(north(k.at, -7000));
    expect(await dispatch(o2.id)).toMatchObject({ result: 'offered', rider_id: near.id });
    expect((await decision(o2.id)).decision.tier).toBe('capacity_fallback');
  });
});
