import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { config } from '../../src/config';
import { api, actors, expectStatus, invariantsOk, pay, placeOrder, signed, uniqueCenter } from '../helpers';

const NOT_NUMBERS: unknown[] = ['', '  ', true, false, null, [], [5], {}, 'NaN', 'Infinity', '0x10', '12abc', '1,5'];
const order = (token: string, body: object) => api('POST', '/api/orders', { token, body, headers: { 'idempotency-key': randomUUID() } });
const evalMode = async (on: boolean, fn: () => Promise<void>) => {
  const c = config as { ENABLE_EVAL_ENDPOINTS: boolean };
  const saved = c.ENABLE_EVAL_ENDPOINTS;
  c.ENABLE_EVAL_ENDPOINTS = on;
  try { await fn(); } finally { c.ENABLE_EVAL_ENDPOINTS = saved; }
};

describe('numbers are never guessed', () => {
  it('refuses coordinates that are not numbers, and accepts numeric strings and zero', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const [r] = a.riders, [c] = a.customers, [rs] = a.restaurants;
    const ping = (body: object) => api('POST', `/api/riders/${r!.id}/location`, { token: r!.token, body });
    for (const bad of [...NOT_NUMBERS, 91, -90.5]) {
      for (const body of [{ lat: bad, lng: 77 }, { location: { lat: bad, lng: 77 } }]) {
        const p = await ping(body);
        expect([JSON.stringify(bad), p.status, p.body.error?.code]).toEqual([JSON.stringify(bad), 400, 'VALIDATION_ERROR']);
      }
      expect([JSON.stringify(bad), (await order(c!.token, { restaurant_id: rs!.id, delivery_location: { lat: bad, lng: 77.59 } })).status]).toEqual([JSON.stringify(bad), 400]);
    }
    expect((await api('POST', `/api/riders/${r!.id}/location`, { token: r!.token, raw: '{"lat": 1e999, "lng": 77}' })).status).toBe(400);
    expect((await ping({ lat: '12.97', lng: ' 77.59 ' })).body.applied).toBe(true);
    expect((await ping({ lat: 0, lng: 0 })).body.applied).toBe(true);
    expect((await ping({ lat: '0', lng: '-0.0' })).status).toBe(202);
  });

  it('a phone that does not know its heading or speed sends null: stored as unknown, not as 0', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const r = a.riders[0]!;
    expectStatus(await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 12, lng: 77, heading: null, speed: null, accuracy: null } }), 202);
    const l = (await pool.query(`select heading, speed_mps, accuracy_m from rider_locations where rider_id=$1`, [r.id])).rows[0];
    expect(l).toEqual({ heading: null, speed_mps: null, accuracy_m: null });
    expect((await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: 12, lng: 77, heading: true } })).status).toBe(400);
  });

  it('refuses quantities, prices, totals and actor counts that are not numbers', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    for (const bad of ['', ' ', true, [3], {}, 'x', '0x10', 'Infinity']) {
      for (const items of [[{ name: 'A', price: 100, quantity: bad }], [{ name: 'A', price: bad, quantity: 1 }]]) {
        expect([JSON.stringify(items), (await order(c!.token, { restaurant_id: r!.id, items })).status]).toEqual([JSON.stringify(items), 400]);
      }
      expect([bad, (await order(c!.token, { restaurant_id: r!.id, total: bad })).status]).toEqual([bad, 400]);
      expect([bad, (await api('POST', '/api/eval/actors', { body: { customers: bad } })).status]).toEqual([bad, 400]);
    }
    expect((await order(c!.token, { restaurant_id: r!.id, items: [{ name: 'A', price: '100', quantity: '2' }] })).body.total).toBe(200);
  });

  it('a character PostgreSQL cannot store is a 400, not a 500', async () => {
    const a = await actors({ near: uniqueCenter() });
    const r = await order(a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, notes: 'a\u0000b' });
    expect([r.status, r.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });
});

describe('true and false in a query', () => {
  it('active=false and include_test=false mean false; anything unclear is refused', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const o = await placeOrder(c!.token, r!.id);
    const gone = await placeOrder(c!.token, r!.id);
    expectStatus(await api('POST', `/api/orders/${gone.id}/status`, { token: c!.token, body: { status: 'CANCELLED' } }), 200);
    const list = async (q: string) => (await api('GET', `/api/orders?${q}`, { token: c!.token })).body.orders?.map((x: any) => x.id).sort();
    for (const t of ['true', '1', 'TRUE']) expect(await list(`active=${t}`)).toEqual([o.id]);
    for (const f of ['false', '0']) expect(await list(`active=${f}`)).toEqual([o.id, gone.id].sort()); // the same as not asking
    expect((await api('GET', '/api/orders?active=maybe', { token: c!.token })).status).toBe(400);
    const shown = async (q: string) => (await api('GET', `/api/restaurants?${q}`)).body.restaurants.map((x: any) => x.id);
    const at = uniqueCenter();
    const near = (await actors({ near: at })).restaurants[0]!.id;
    const pt = `lat=${at.lat}&lng=${at.lng}`;
    expect(await shown(`${pt}&include_test=true`)).toContain(near);
    expect(await shown(`${pt}&include_test=false`)).not.toContain(near);
    for (const q of ['lat=&lng=77', 'lat=95&lng=77', 'lat=12']) expect([q, (await api('GET', `/api/restaurants?${q}`)).status]).toEqual([q, 400]);
  });
});

describe('amounts of money', () => {
  it('refuses an order too large to store or pay, without using up the key', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const key = randomUUID();
    const send = (body: object) => api('POST', '/api/orders', { token: c!.token, body: { restaurant_id: r!.id, ...body }, headers: { 'idempotency-key': key } });
    const huge = await send({ items: Array.from({ length: 30 }, (_, i) => ({ name: `Item ${i}`, price: 10_000_000, quantity: 50 })) });
    expect([huge.status, huge.body.error.code]).toEqual([422, 'ORDER_TOTAL_TOO_LARGE']);
    const big = await send({ items: [{ name: 'Feast', price: 10_000_000, quantity: 10 }] });
    expect([big.status, big.body.total]).toEqual([201, 100_000_000]);
    expect((await pay(big.body.id, big.body.total)).status).toBe(200);
  });

  it('refuses payment amounts outside what an order can cost, and another currency, leaving the order payable', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const id = `evt_${randomUUID()}`;
    const send = (data: string) => { const s = signed(`{"id":"${id}","type":"payment.succeeded","data":{"order_id":"${o.id}",${data}}}`); return api('POST', '/api/payments/webhook', { raw: s.raw, headers: { 'x-signature': s.header } }); };
    for (const amount of ['2147483648', '3000000000', '1e30', '-1', '0', '1.5', 'true', `"${o.total}"`, 'null']) {
      const r = await send(`"amount":${amount}`);
      expect([amount, r.status, r.body.error?.code]).toEqual([amount, 400, 'INVALID_PAYLOAD']);
    }
    const usd = await send(`"amount":${o.total},"currency":"USD"`);
    expect([usd.status, usd.body.error?.code]).toEqual([422, 'CURRENCY_MISMATCH']);
    expect((await api('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token })).body.payment_status).toBe('PENDING');
    expect((await send(`"amount":${o.total},"currency":"inr"`)).body.payment_status).toBe('PAID'); // same event id
  });

  it('a failed payment can be followed by a successful one', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const s = signed({ id: `evt_${randomUUID()}`, type: 'payment.failed', data: { order_id: o.id, amount: o.total } });
    expect((await api('POST', '/api/payments/webhook', { raw: s.raw, headers: { 'x-signature': s.header } })).body.payment_status).toBe('FAILED');
    expect((await api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0]!.token, body: { status: 'ACCEPTED' } })).body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await pay(o.id, o.total)).body.payment_status).toBe('PAID');
  });

  it('paying and cancelling at the same moment never leaves money without a record', async () => {
    const a = await actors({ near: uniqueCenter(), customers: 1 });
    const [c] = a.customers, [r] = a.restaurants;
    for (let i = 0; i < 12; i++) {
      const o = await placeOrder(c!.token, r!.id);
      const [p, x] = await Promise.all([pay(o.id, o.total), api('POST', `/api/orders/${o.id}/status`, { token: c!.token, body: { status: 'CANCELLED' } })]);
      expect([p.status, x.status]).toEqual([200, 200]);
      const now = (await api('GET', `/api/orders/${o.id}`, { token: c!.token })).body;
      expect([now.status, now.payment_status]).toEqual(['CANCELLED', 'REFUNDED']);
      expect((await pool.query(`select count(*) n from payments where order_id=$1`, [o.id])).rows[0].n).toBe(1);
    }
    await invariantsOk();
  });

  it('rupees and paise in one request are refused when they contradict each other', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const send = (items: object[], total?: number) => order(c!.token, { restaurant_id: r!.id, items, ...(total ? { total } : {}) });
    const mixed = await send([{ name: 'A', price: 24950, quantity: 1 }], 249.5); // paise, then rupees
    expect(mixed.status).toBe(400);
    expect(JSON.stringify(mixed.body)).toMatch(/paise/);
    expect((await send([{ name: 'A', price: 249.5, quantity: 2 }], 499)).body.total).toBe(49_900);
    expect((await send([{ name: 'A', price: 249.5, quantity: 1 }], 279.5)).body.total).toBe(24_950); // a total with someone's fee on top
  });
});

describe('outside evaluation mode', () => {
  it('an order must name what is bought, and only menu prices count', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const menu = (await api('GET', `/api/restaurants/${r!.id}`)).body.menu;
    await evalMode(false, async () => {
      const none = await order(c!.token, { restaurant_id: r!.id });
      expect([none.status, none.body.error?.code]).toEqual([400, 'ITEMS_REQUIRED']);
      const unknown = await order(c!.token, { restaurant_id: r!.id, items: [{ name: 'Not on the menu' }] });
      expect(unknown.body.error.code).toBe('MENU_ITEM_NOT_FOUND');
      const cheap = await order(c!.token, { restaurant_id: r!.id, items: [{ menu_item_id: menu[0].id, price: 1, quantity: 2 }], total: 2 });
      expect([cheap.status, cheap.body.total]).toEqual([201, menu[0].price * 2 + 3000]);
    });
    await evalMode(true, async () => expect((await order(c!.token, { restaurant_id: r!.id })).status).toBe(201));
  });
});
