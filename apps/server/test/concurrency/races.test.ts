import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/db/pool';
import { expireOffer, expireOverdueOffers, dispatchOrder } from '../../src/modules/dispatch/engine';
import { api, actors, backdateOffer, dispatch, expectStatus, invariantsOk, pay, placeOrder, readyOrder, riderLoad, signed, uniqueCenter } from '../helpers';

const N = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
afterEach(async () => { await invariantsOk(); });

describe('concurrency: idempotency & payments', () => {
  it('1. 100 parallel creates with the same Idempotency-Key create exactly one order', async () => {
    const a = await actors({ near: uniqueCenter() });
    const key = randomUUID();
    const res = await N(100, () => api('POST', '/api/orders', { token: a.customers[0]!.token, body: { restaurant_id: a.restaurants[0]!.id }, headers: { 'idempotency-key': key } }));
    expect(res.every((r) => r.status === 201)).toBe(true);
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    expect(res.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(99);
    const n = (await pool.query(`select count(*) n from orders where customer_id=$1`, [a.customers[0]!.id])).rows[0].n;
    expect(n).toBe(1);
  });

  it('8. duplicate webhook deliveries (same id, and different ids) apply payment once', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const s = signed({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const same = await N(20, () => api('POST', '/api/payments/webhook', { raw: s.raw, headers: { 'x-signature': s.header } }));
    expect(same.filter((r) => r.status === 200)).toHaveLength(1);
    expect(same.filter((r) => r.status === 409 && r.body.error.code === 'DUPLICATE_EVENT')).toHaveLength(19);
    const o2 = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const diff = await N(10, () => pay(o2.id, o2.total));
    expect(diff.filter((r) => r.status === 200)).toHaveLength(1);
    expect(diff.filter((r) => r.body?.error?.code === 'PAYMENT_ALREADY_PROCESSED')).toHaveLength(9);
    expect((await pool.query(`select count(*) n from payments where order_id = any($1::uuid[])`, [[o.id, o2.id]])).rows[0].n).toBe(2);
  });
});

describe('concurrency: dispatch', () => {
  it('2 & 9. many workers dispatching the same READY order (duplicate jobs) create exactly one offer', async () => {
    const a = await actors({ riders: 5, near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const res = await N(25, () => dispatchOrder(o.id, 'dup'));
    expect(res.filter((r) => r.result === 'offered')).toHaveLength(1);
    const offers = (await pool.query(`select rider_id from dispatch_offers where order_id=$1`, [o.id])).rows;
    expect(offers).toHaveLength(1);
    const loads = (await pool.query(`select sum(load) s from riders where id = any($1::uuid[])`, [a.riders.map((r) => r.id)])).rows[0].s;
    expect(loads).toBe(1);
  });

  it('4. many orders competing for one rider never exceed its capacity', async () => {
    const a = await actors({ riders: 1, capacity: 2, near: uniqueCenter() });
    const orders = await N(10, () => readyOrder(a.customers[0]!, a.restaurants[0]!));
    const res = await N(10, (i) => dispatchOrder(orders[i]!.id, 'race'));
    expect(res.filter((r) => r.result === 'offered')).toHaveLength(2);
    expect(await riderLoad(a.riders[0]!.id)).toBe(2);
  });

  it('3. concurrent accepts of one offer produce exactly one assignment', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    const res = await N(30, () => api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(res.filter((r) => !r.body.idempotent_replay)).toHaveLength(1);
    expect((await pool.query(`select count(*) n from rider_assignments where order_id=$1`, [o.id])).rows[0].n).toBe(1);
    expect(await riderLoad(rd.id)).toBe(1);
  });

  it('12. batch race: a busy rider with one free slot receives at most one more order', async () => {
    const a = await actors({ riders: 1, capacity: 2, near: uniqueCenter(), radius_m: 200 });
    const rd = a.riders[0]!;
    const first = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(first.id);
    if (d.result !== 'offered') throw new Error('no offer');
    expectStatus(await api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }), 200);
    const more = await N(6, () => readyOrder(a.customers[0]!, a.restaurants[0]!));
    const res = await N(6, (i) => dispatchOrder(more[i]!.id, 'batch-race'));
    expect(res.filter((r) => r.result === 'offered')).toHaveLength(1);
    expect(await riderLoad(rd.id)).toBe(2);
  });
});

describe('concurrency: expiry, cancellation, delivery', () => {
  it('5. acceptance racing expiry: exactly one outcome, never both, slot accounting exact', async () => {
    let accepted = 0, expired = 0;
    for (let i = 0; i < 12; i++) {
      const a = await actors({ riders: 1, near: uniqueCenter() });
      const rd = a.riders[0]!;
      const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
      const d = await dispatch(o.id);
      if (d.result !== 'offered') throw new Error('no offer');
      // Expire ~40 ms from now, then fire both sides around the boundary.
      await pool.query(`update dispatch_offers set expires_at = clock_timestamp() + interval '40 milliseconds' where id=$1`, [d.offer_id]);
      await new Promise((r) => setTimeout(r, 25 + (i % 4) * 8));
      const [acc, exp] = await Promise.all([
        api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }),
        (async () => { await new Promise((r) => setTimeout(r, 15)); return expireOffer(d.offer_id, 'race'); })(),
      ]);
      const st = (await pool.query(`select status from dispatch_offers where id=$1`, [d.offer_id])).rows[0].status;
      if (acc.status === 200) { accepted++; expect(st).toBe('ACCEPTED'); expect(exp).toBe(false); expect(await riderLoad(rd.id)).toBe(1); }
      else { expired++; expect(acc.body.error.code).toBe('OFFER_EXPIRED'); expect(st).toBe('EXPIRED'); expect(await riderLoad(rd.id)).toBe(0); }
    }
    expect(accepted + expired).toBe(12);
  });

  it('5b. accepts landing exactly on the deadline are never recorded after it', async () => {
    const n = 60;
    const a = await actors({ riders: n, near: uniqueCenter(), capacity: 1 });
    const token = new Map(a.riders.map((r) => [r.id, r.token]));
    for (let round = 0; round < 3; round++) {
      const offers = await Promise.all(Array.from({ length: n / 3 }, async () => {
        const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
        const d = await dispatch(o.id);
        if (d.result !== 'offered') throw new Error('no offer');
        return d;
      }));
      // All offers share one deadline; accepts sweep across it in 1 ms steps.
      const ids = offers.map((d) => d.offer_id);
      await pool.query(`update dispatch_offers set expires_at = clock_timestamp() + interval '60 milliseconds' where id = any($1::uuid[])`, [ids]);
      const res = await Promise.all(offers.map(async (d, i) => {
        await new Promise((r) => setTimeout(r, 40 + i));
        return api('POST', `/api/riders/${d.rider_id}/offers/${d.offer_id}/accept`, { token: token.get(d.rider_id)! });
      }));
      const rows = (await pool.query(`select id, status, responded_at > expires_at late from dispatch_offers where id = any($1::uuid[])`, [ids])).rows;
      expect(rows.filter((r) => r.status === 'ACCEPTED' && r.late)).toEqual([]);
      expect(rows.filter((r) => r.status === 'ACCEPTED')).toHaveLength(res.filter((r) => r.status === 200).length);
    }
  });

  it('8b. a late accept is rejected even if the expiry job never ran (DB clock decides)', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    await backdateOffer(d.offer_id);
    const r = await api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('OFFER_EXPIRED');
    expect(await riderLoad(rd.id)).toBe(0);
    expect((await api('GET', `/api/riders/${rd.id}/offers`, { token: rd.token })).body.offers).toHaveLength(0);
  });

  it('6. cancellation racing acceptance leaves no live assignment and no leaked slot', async () => {
    for (let i = 0; i < 8; i++) {
      const a = await actors({ riders: 1, near: uniqueCenter() });
      const rd = a.riders[0]!;
      const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
      const d = await dispatch(o.id);
      if (d.result !== 'offered') throw new Error('no offer');
      await Promise.all([
        api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }),
        api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0]!.token, body: { status: 'CANCELLED' } }),
      ]);
      const ord = (await pool.query(`select status from orders where id=$1`, [o.id])).rows[0];
      expect(ord.status).toBe('CANCELLED');
      expect(await riderLoad(rd.id)).toBe(0);
      expect((await pool.query(`select count(*) n from rider_assignments where order_id=$1 and status='ACTIVE'`, [o.id])).rows[0].n).toBe(0);
    }
  });

  it('7. concurrent DELIVERED requests release capacity exactly once', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    expectStatus(await api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }), 200);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: rd.token, body: { status: 'PICKED_UP' } }), 200);
    const res = await N(15, () => api('POST', `/api/orders/${o.id}/status`, { token: rd.token, body: { status: 'DELIVERED' } }));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(res.filter((r) => r.body.changed)).toHaveLength(1);
    expect(await riderLoad(rd.id)).toBe(0);
  });

  it('14. concurrent status transitions: one winner, one history row', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    await pay(o.id, o.total);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0]!.token, body: { status: 'ACCEPTED' } }), 200);
    const res = await N(20, () => api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0]!.token, body: { status: 'READY' } }));
    expect(res.filter((r) => r.body.changed)).toHaveLength(1);
    expect((await pool.query(`select count(*) n from order_status_history where order_id=$1 and to_status='READY'`, [o.id])).rows[0].n).toBe(1);
    // Accept vs cancel from different actors on a fresh order.
    const o2 = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    await pay(o2.id, o2.total);
    const [x, y] = await Promise.all([
      api('POST', `/api/orders/${o2.id}/status`, { token: a.restaurants[0]!.token, body: { status: 'ACCEPTED' } }),
      api('POST', `/api/orders/${o2.id}/status`, { token: a.customers[0]!.token, body: { status: 'CANCELLED' } }),
    ]);
    expect([x.status, y.status].filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    const final = (await pool.query(`select status from orders where id=$1`, [o2.id])).rows[0].status;
    expect(['ACCEPTED', 'CANCELLED']).toContain(final);
  });
});

describe('concurrency: recovery', () => {
  it('10. worker crash after creating an offer: sweeper expires it, frees the slot, order is re-offered', async () => {
    const a = await actors({ riders: 2, near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id); // no expiry job scheduled: simulates crash before the relay ran
    if (d.result !== 'offered') throw new Error('no offer');
    await backdateOffer(d.offer_id);
    expect(await dispatchOrder(o.id)).toMatchObject({ result: 'offered' }); // dispatch itself also cleans up late expiries
    const offers = (await pool.query(`select rider_id, status from dispatch_offers where order_id=$1 order by created_at`, [o.id])).rows;
    expect(offers.map((x) => x.status)).toEqual(['EXPIRED', 'PENDING']);
    expect(offers[1].rider_id).not.toBe(offers[0].rider_id); // fair: next rider
    expect(await riderLoad(d.rider_id)).toBe(0);
  });

  it('11 & 13. stale riders are excluded and many expired reservations are recovered', async () => {
    const a = await actors({ riders: 6, capacity: 1, near: uniqueCenter() });
    const orders = await N(6, () => readyOrder(a.customers[0]!, a.restaurants[0]!));
    const res = await N(6, (i) => dispatchOrder(orders[i]!.id));
    const offered = res.filter((r): r is Extract<typeof r, { result: 'offered' }> => r.result === 'offered');
    expect(offered).toHaveLength(6);
    for (const r of offered) await backdateOffer(r.offer_id);
    // Every rider goes stale before the sweeper runs.
    await pool.query(`update rider_locations set last_seen = now() - interval '2 minutes' where rider_id = any($1::uuid[])`, [a.riders.map((r) => r.id)]);
    expect(await expireOverdueOffers()).toBeGreaterThanOrEqual(6);
    const loads = (await pool.query(`select sum(load) s from riders where id = any($1::uuid[])`, [a.riders.map((r) => r.id)])).rows[0].s;
    expect(loads).toBe(0);
    for (const o of orders) expect((await dispatchOrder(o.id)).result).toBe('no_rider');
  });
});
