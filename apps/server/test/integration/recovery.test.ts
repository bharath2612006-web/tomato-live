import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/db/pool';
import { config } from '../../src/config';
import { releaseSilentRiders } from '../../src/modules/dispatch/engine';
import { drainOutbox } from '../../src/worker/relay';
import { redis } from '../../src/lib/redis';
import { orderStreamKey } from '../../src/modules/tracking/live';
import { api, actors, backdateOffer, dispatch, expectStatus, invariantsOk, pay, placeOrder, readyOrder, riderLoad, uniqueCenter } from '../helpers';

afterEach(async () => { await invariantsOk(); });
const N = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const order = async (id: string) => (await pool.query(`select * from orders where id=$1`, [id])).rows[0];
const waited = (id: string, seconds: number) => pool.query(`update orders set waiting_since = clock_timestamp() - make_interval(secs => $2) where id=$1`, [id, seconds]);
/** No ping, and no accept, for this long. */
async function silent(riderId: string, seconds: number) {
  await pool.query(`update rider_locations set last_seen = clock_timestamp() - make_interval(secs => $2) where rider_id=$1`, [riderId, seconds]);
  await pool.query(`update orders set assigned_at = clock_timestamp() - make_interval(secs => $2) where rider_id=$1`, [riderId, seconds]);
}
const LIMIT = config.DISPATCH_GIVE_UP_MINUTES * 60;
const SILENT = config.REASSIGN_AFTER_SILENT_SECONDS;

describe('an order nobody can deliver', () => {
  it('is cancelled and refunded after the waiting limit, and says why', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    await waited(o.id, LIMIT - 5);
    expect((await dispatch(o.id)).result).toBe('no_rider');
    await waited(o.id, LIMIT + 1);
    expect((await dispatch(o.id)).result).toBe('gave_up');
    const g = (await api('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token })).body;
    expect(g).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUNDED', cancelled_by: 'SYSTEM', cancel_reason: expect.stringMatching(/no rider/i) });
    const tl = (await api('GET', `/api/orders/${o.id}/timeline`, { token: a.customers[0]!.token })).body;
    expect(tl.history.at(-1)).toMatchObject({ from_status: 'READY', to_status: 'CANCELLED', actor_role: 'SYSTEM' });
    expect((await dispatch(o.id)).result).toBe('skipped');
    const ask = await api('POST', '/api/support/ask', { token: a.customers[0]!.token, body: { question: 'Why was my order cancelled?', order_id: o.id } });
    expect(ask.body.answer).toMatch(/no rider was available/i);
  });

  it('never takes slots from riders who arrive later', async () => {
    const near = uniqueCenter();
    const old = await actors({ near });
    const stale = await readyOrder(old.customers[0]!, old.restaurants[0]!);
    await waited(stale.id, LIMIT + 1);
    const later = await actors({ riders: 1, near });
    expect((await dispatch(stale.id)).result).toBe('gave_up');
    expect(await riderLoad(later.riders[0]!.id)).toBe(0);
  });

  it('does not cut off a rider who is still deciding', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    await waited(o.id, LIMIT + 1);
    expect((await dispatch(o.id)).result).toBe('skipped');
    expectStatus(await api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }), 200);
    expect((await order(o.id)).status).toBe('READY');
  });

  it('gives up once the last offer has expired, freeing the slot', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    await backdateOffer(d.offer_id);
    await waited(o.id, LIMIT + 1);
    expect((await dispatch(o.id)).result).toBe('gave_up');
    expect(await riderLoad(a.riders[0]!.id)).toBe(0);
  });
});

describe('a rider who disappears after accepting', () => {
  async function assigned(near = uniqueCenter()) {
    const a = await actors({ riders: 1, near });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    const rd = a.riders[0]!;
    expectStatus(await api('POST', `/api/riders/${rd.id}/offers/${d.offer_id}/accept`, { token: rd.token }), 200);
    return { a, o, rd, offerId: d.offer_id };
  }
  const pickUp = (o: { id: string }, token: string) => api('POST', `/api/orders/${o.id}/status`, { token, body: { status: 'PICKED_UP' } });

  it('loses the order, which goes to the next rider with a full new wait', async () => {
    const near = uniqueCenter();
    const { a, o, rd, offerId } = await assigned(near);
    await waited(o.id, LIMIT + 60); // assigned long ago: must not be mistaken for a long search
    await silent(rd.id, SILENT + 1);
    expect(await releaseSilentRiders()).toContain(o.id);
    expect(await order(o.id)).toMatchObject({ status: 'READY', rider_id: null, assigned_at: null });
    expect(await riderLoad(rd.id)).toBe(0);
    const next = (await actors({ riders: 1, near })).riders[0]!;
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: next.id });
    // The first rider comes back: neither the old accept nor a pickup may succeed.
    expectStatus(await api('POST', `/api/riders/${rd.id}/location`, { token: rd.token, body: near }), 202);
    const again = await api('POST', `/api/riders/${rd.id}/offers/${offerId}/accept`, { token: rd.token });
    expect([again.status, again.body.error?.code]).toEqual([409, 'ORDER_NOT_AVAILABLE']);
    expect((await pickUp(o, rd.token)).status).toBe(404);
    await drainOutbox();
    const tl = (await api('GET', `/api/orders/${o.id}/timeline`, { token: a.customers[0]!.token })).body;
    expect(tl.dispatch.map((x: any) => x.type)).toContain('rider_unassigned');
  });

  it('is asked again only after showing up again, and after everyone else', async () => {
    const near = uniqueCenter();
    const { o, rd } = await assigned(near);
    await silent(rd.id, SILENT + 1);
    await releaseSilentRiders();
    // A silence limit below the offline limit leaves the vanished rider looking online.
    await pool.query(`update rider_locations set last_seen = (select waiting_since from orders where id=$2) - interval '1 second' where rider_id=$1`, [rd.id, o.id]);
    await pool.query(`update riders set status='ONLINE' where id=$1`, [rd.id]);
    expect((await dispatch(o.id)).result).toBe('no_rider');
    expectStatus(await api('POST', `/api/riders/${rd.id}/location`, { token: rd.token, body: near }), 202);
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: rd.id });
    await drainOutbox();
    const asked = (await redis.xrange(orderStreamKey(o.id), '-', '+')).map(([, f]) => ({ event: f[1], data: JSON.parse(f[3]!) })).filter((e) => e.event === 'dispatch_update');
    expect(asked.length).toBeGreaterThan(0);
    for (const e of asked) expect(e.data).not.toHaveProperty('rider_id'); // the customer learns who only on assignment
  });

  it('keeps the order while silent for less than the limit, and after picking it up', async () => {
    const { o, rd } = await assigned();
    await silent(rd.id, SILENT - 10);
    expect(await releaseSilentRiders()).not.toContain(o.id);
    expectStatus(await pickUp(o, rd.token), 200);
    await silent(rd.id, SILENT + 600); // the food is with them now; ops has to call
    expect(await releaseSilentRiders()).not.toContain(o.id);
    expect(await order(o.id)).toMatchObject({ status: 'PICKED_UP', rider_id: rd.id });
  });

  it('counts accepting as a sign of life', async () => {
    const { o, rd } = await assigned();
    await pool.query(`update rider_locations set last_seen = clock_timestamp() - make_interval(secs => $2) where rider_id=$1`, [rd.id, SILENT + 60]);
    expect(await releaseSilentRiders()).not.toContain(o.id);
  });

  it('racing a pickup and several workers: one outcome, slot released at most once', async () => {
    for (let i = 0; i < 8; i++) {
      const { o, rd } = await assigned();
      await silent(rd.id, SILENT + 1);
      const [p] = await Promise.all([pickUp(o, rd.token), ...[1, 2, 3].map(() => releaseSilentRiders())]);
      const now = await order(o.id);
      if (p!.status === 200) { expect(now).toMatchObject({ status: 'PICKED_UP', rider_id: rd.id }); expect(await riderLoad(rd.id)).toBe(1); }
      else { expect(now).toMatchObject({ status: 'READY', rider_id: null }); expect(await riderLoad(rd.id)).toBe(0); }
    }
  });
});

describe('a payment that arrives after the order was cancelled', () => {
  async function cancelled() {
    const a = await actors({ near: uniqueCenter() });
    const c = a.customers[0]!;
    const o = await placeOrder(c.token, a.restaurants[0]!.id);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: c.token, body: { status: 'CANCELLED' } }), 200);
    return { c, o };
  }

  it('is recorded as refunded and never revives the order', async () => {
    const { c, o } = await cancelled();
    const id = `evt_${randomUUID()}`;
    expect((await pay(o.id, o.total + 1, id)).body.error.code).toBe('AMOUNT_MISMATCH');
    const r = expectStatus(await pay(o.id, o.total, id), 200);
    expect(r.body).toMatchObject({ received: true, order_id: o.id, payment_status: 'REFUNDED' });
    expect((await api('GET', `/api/orders/${o.id}`, { token: c.token })).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUNDED' });
    expect((await pool.query(`select amount, status from payments where order_id=$1`, [o.id])).rows).toEqual([{ amount: o.total, status: 'REFUNDED' }]);
    expect((await pay(o.id, o.total, id)).body.error.code).toBe('DUPLICATE_EVENT');
    const ask = await api('POST', '/api/support/ask', { token: c.token, body: { question: 'What happened to my payment?', order_id: o.id } });
    expect(ask.body.answer).toMatch(/refunded/i);
  });

  it('is refunded once under parallel deliveries', async () => {
    const { o } = await cancelled();
    const res = await N(10, () => pay(o.id, o.total));
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect(res.filter((r) => r.body?.error?.code === 'PAYMENT_ALREADY_PROCESSED')).toHaveLength(9);
  });

  it('racing the cancellation: the money is always either refunded or attached to a live order', async () => {
    for (let i = 0; i < 6; i++) {
      const a = await actors({ near: uniqueCenter() });
      const c = a.customers[0]!;
      const o = await placeOrder(c.token, a.restaurants[0]!.id);
      const [p] = await Promise.all([pay(o.id, o.total), api('POST', `/api/orders/${o.id}/status`, { token: c.token, body: { status: 'CANCELLED' } })]);
      expect(p!.status).toBe(200);
      expect(await order(o.id)).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUNDED' });
    }
  });
});

describe('orders written in other formats', () => {
  it('prices a named item from the menu, and uses the total when an unlisted item has no price', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const menu = (await api('GET', `/api/restaurants/${r!.id}`)).body.menu;
    const o1 = await placeOrder(c!.token, r!.id, { items: [{ name: menu[1].name.toUpperCase(), qty: 2 }] });
    expect(o1).toMatchObject({ subtotal: menu[1].price * 2, items: [{ menu_item_id: menu[1].id, quantity: 2 }] });
    const o2 = await placeOrder(c!.token, r!.id, { items: [{ name: 'Pizza', qty: 1 }, { name: 'Coke', qty: 2 }], total: 45600 });
    expect(o2).toMatchObject({ total: 45600, delivery_fee: 0 });
    expect(o2.items[0].name).toBe('1 x Pizza, 2 x Coke');
    const o3 = await placeOrder(c!.token, r!.id, { items: [{ name: 'Pizza', price: 25000, qty: 2 }] });
    expect(o3).toMatchObject({ total: 50000, delivery_fee: 0 }); // pays exactly what it ordered
    // Evaluation mode: an unlisted item without any price costs the same as the first menu item.
    const body = { restaurant_id: r!.id, items: [{ name: 'Pizza', qty: 2 }] };
    const o4 = await placeOrder(c!.token, r!.id, body);
    expect(o4).toMatchObject({ subtotal: menu[0].price * 2, items: [{ name: 'Pizza', menu_item_id: null, quantity: 2 }] });
    (config as { ENABLE_EVAL_ENDPOINTS: boolean }).ENABLE_EVAL_ENDPOINTS = false;
    try {
      const none = await api('POST', '/api/orders', { token: c!.token, body, headers: { 'idempotency-key': randomUUID() } });
      expect([none.status, none.body.error.code]).toEqual([422, 'MENU_ITEM_NOT_FOUND']);
      const listed = await api('POST', '/api/orders', { token: c!.token, body: { restaurant_id: r!.id, items: [{ name: menu[1].name }] }, headers: { 'idempotency-key': randomUUID() } });
      expect(listed.status).toBe(201);
    } finally {
      (config as { ENABLE_EVAL_ENDPOINTS: boolean }).ENABLE_EVAL_ENDPOINTS = true;
    }
  });
});
