import { config } from '../../src/config';
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/db/pool';
import { api, actors, dispatch, expectStatus, invariantsOk, pay, placeOrder, readyOrder, riderLoad, uniqueCenter } from '../helpers';
import { drainOutbox } from '../../src/worker/relay';
import { haversine } from '../../src/lib/geo';

afterAll(async () => { await invariantsOk(); });

describe('evaluation contract', () => {
  it('creates actors with exactly the documented shape', async () => {
    const r = await api('POST', '/api/eval/actors', { body: { riders: 2, restaurants: 1, customers: 1, near: uniqueCenter(), rider_capacity: 2 } });
    expect(r.status).toBe(201);
    expect(r.body.riders[0]).toMatchObject({ id: expect.any(String), token: expect.any(String), capacity: 2 });
    expect(r.body.restaurants[0]).toMatchObject({ id: expect.any(String), token: expect.any(String) });
    expect(r.body.customers[0]).toMatchObject({ id: expect.any(String), token: expect.any(String) });
    const me = await api('GET', '/api/auth/me', { token: r.body.riders[0].token });
    expect(me.body.user).toMatchObject({ id: r.body.riders[0].id, role: 'RIDER' });
  });

  it('order JSON has id, status and integer total', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    expect(o).toMatchObject({ id: expect.any(String), status: 'PLACED', payment_status: 'PENDING' });
    expect(Number.isInteger(o.total)).toBe(true);
    const g = await api('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token });
    expect(g.body).toMatchObject({ id: o.id, status: 'PLACED', total: o.total });
  });

  it('accepts menu items, quick total and location aliases', async () => {
    const a = await actors({ near: uniqueCenter() });
    const menu = await api('GET', `/api/restaurants/${a.restaurants[0]!.id}`);
    const item = menu.body.menu[0];
    const o1 = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id, { items: [{ menu_item_id: item.id, quantity: 2 }] });
    expect(o1.subtotal).toBe(item.price * 2);
    expect(o1.total).toBe(o1.subtotal + o1.delivery_fee);
    const o2 = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id, { total: 45600 });
    expect(o2.total).toBe(45600);
    const o3 = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id, { dropoff: { latitude: o1.dropoff.lat + 0.001, longitude: o1.dropoff.lng } });
    expect(o3.dropoff.lat).toBeCloseTo(o1.dropoff.lat + 0.001, 5);
  });

  it('refuses client-declared prices when eval mode is off; menu prices always work', async () => {
    const a = await actors({ near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const saved = config.ENABLE_EVAL_ENDPOINTS;
    (config as { ENABLE_EVAL_ENDPOINTS: boolean }).ENABLE_EVAL_ENDPOINTS = false;
    try {
      const k = () => ({ 'idempotency-key': randomUUID() });
      const quick = await api('POST', '/api/orders', { token: c!.token, body: { restaurant_id: r!.id, total: 100 }, headers: k() });
      expect(quick.status).toBe(422);
      expect(quick.body.error.code).toBe('CLIENT_PRICING_DISABLED');
      const adhoc = await api('POST', '/api/orders', { token: c!.token, body: { restaurant_id: r!.id, items: [{ name: 'x', price: 1, quantity: 1 }] }, headers: k() });
      expect(adhoc.body.error.code).toBe('CLIENT_PRICING_DISABLED');
      // An order with nothing in it is only filled in for the evaluator; a real customer must choose something.
      const empty = await api('POST', '/api/orders', { token: c!.token, body: { restaurant_id: r!.id }, headers: k() });
      expect([empty.status, empty.body.error?.code]).toEqual([400, 'ITEMS_REQUIRED']);
      const menu = (await api('GET', `/api/restaurants/${r!.id}`)).body.menu;
      const fromMenu = await api('POST', '/api/orders', { token: c!.token, body: { restaurant_id: r!.id, items: [{ menu_item_id: menu[0].id, quantity: 1 }] }, headers: k() });
      expect([fromMenu.status, fromMenu.body.subtotal]).toEqual([201, menu[0].price]);
    } finally {
      (config as { ENABLE_EVAL_ENDPOINTS: boolean }).ENABLE_EVAL_ENDPOINTS = saved;
    }
  });

  it('reusing an Idempotency-Key with a different payload is a 409 conflict', async () => {
    const a = await actors({ near: uniqueCenter() });
    const key = randomUUID();
    const first = await api('POST', '/api/orders', { token: a.customers[0]!.token, body: { restaurant_id: a.restaurants[0]!.id }, headers: { 'idempotency-key': key } });
    expect(first.status).toBe(201);
    const again = await api('POST', '/api/orders', { token: a.customers[0]!.token, body: { restaurant_id: a.restaurants[0]!.id }, headers: { 'idempotency-key': key } });
    expect(again.body.id).toBe(first.body.id);
    const other = await api('POST', '/api/orders', { token: a.customers[0]!.token, body: { restaurant_id: a.restaurants[0]!.id, notes: 'changed' }, headers: { 'idempotency-key': key } });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('full lifecycle through the dispatch worker', () => {
  it('PLACED -> paid -> ACCEPTED -> READY -> offer -> accept -> PICKED_UP -> DELIVERED, releasing capacity', async () => {
    const a = await actors({ riders: 2, near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const o = await readyOrder(c!, r!);

    const d = await dispatch(o.id);
    expect(d.result).toBe('offered');
    const rider = a.riders.find((x) => d.result === 'offered' && x.id === d.rider_id)!;
    expect(await riderLoad(rider.id)).toBe(1); // reservation

    const offers = await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    expect(offers.body.offers).toHaveLength(1);
    expect(offers.body.offers[0]).toMatchObject({ offer_id: expect.any(String), order_id: o.id });

    const acc = expectStatus(await api('POST', `/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`, { token: rider.token }), 200);
    expect(acc.body).toMatchObject({ order_id: o.id, rider_id: rider.id, status: 'ACCEPTED' });
    expect(await riderLoad(rider.id)).toBe(1); // converted, not double counted
    const again = expectStatus(await api('POST', `/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`, { token: rider.token }), 200);
    expect(again.body.idempotent_replay).toBe(true);

    expect((await api('GET', `/api/orders/${o.id}`, { token: c!.token })).body).toMatchObject({ status: 'READY', rider_id: rider.id });
    expectStatus(await api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: o.pickup.lat, lng: o.pickup.lng } }), 202);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } }), 200);
    const del = expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } }), 200);
    expect(del.body.status).toBe('DELIVERED');
    expect(await riderLoad(rider.id)).toBe(0); // released exactly once
    await drainOutbox();
    const tl = await api('GET', `/api/orders/${o.id}/timeline`, { token: c!.token });
    expect(tl.body.history.map((h: any) => h.to_status)).toEqual(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
  });

  it('offers the NEAREST available rider, then the next one after a reject', async () => {
    const center = uniqueCenter();
    const a = await actors({ riders: 3, near: center, radius_m: 100 });
    const r = a.restaurants[0]!;
    const rest = (await api('GET', `/api/restaurants/${r.id}`)).body;
    // Place riders at 300 m, 900 m and 2 km from the restaurant.
    const at = (m: number) => ({ lat: rest.lat + m / 111320, lng: rest.lng });
    const [near, mid, far] = a.riders;
    for (const [rd, m] of [[near, 300], [mid, 900], [far, 2000]] as const) {
      expectStatus(await api('POST', `/api/riders/${rd!.id}/location`, { token: rd!.token, body: at(m) }), 202);
    }
    const o = await readyOrder(a.customers[0]!, r);
    const d1 = await dispatch(o.id);
    expect(d1).toMatchObject({ result: 'offered', rider_id: near!.id });
    expect(d1.result === 'offered' && d1.distance_m).toBeGreaterThan(250);
    const off = (await api('GET', `/api/riders/${near!.id}/offers`, { token: near!.token })).body.offers[0];
    expectStatus(await api('POST', `/api/riders/${near!.id}/offers/${off.offer_id}/reject`, { token: near!.token, body: {} }), 200);
    expect(await riderLoad(near!.id)).toBe(0);
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: mid!.id });
  });

  it('actors made without a radius: restaurants are at `near`, so the rider closest to it is the nearest one', async () => {
    const center = uniqueCenter();
    const { body } = await api('POST', '/api/eval/actors', { body: { riders: 3, restaurants: 20, customers: 1, near: center, rider_capacity: 2 } });
    for (const r of body.restaurants) expect(haversine(center, r.location)).toBeLessThanOrEqual(151);
    // 50 m, 500 m and 1 km from `near`, each in another direction.
    const [close, mid, far] = body.riders;
    for (const [rd, north, east] of [[close, 50, 0], [mid, 0, 500], [far, -1000, 0]]) {
      const at = { lat: center.lat + north / 111_195, lng: center.lng + east / (111_195 * Math.cos((center.lat * Math.PI) / 180)) };
      expectStatus(await api('POST', `/api/riders/${rd.id}/location`, { token: rd.token, body: at }), 202);
    }
    const o = await readyOrder(body.customers[0], body.restaurants[0]);
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: close.id });
  });

  it('excludes offline (silent > 60 s) and unavailable riders, then recovers when one comes back', async () => {
    const a = await actors({ riders: 2, near: uniqueCenter() });
    const [r1, r2] = a.riders;
    await pool.query(`update rider_locations set last_seen = now() - interval '61 seconds' where rider_id=$1`, [r1!.id]);
    expectStatus(await api('POST', `/api/riders/${r2!.id}/availability`, { token: r2!.token, body: { online: false } }), 200);
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    expect(d.result).toBe('no_rider');
    const row = (await pool.query(`select next_dispatch_at > now() later, dispatch_attempts from orders where id=$1`, [o.id])).rows[0];
    expect(row.later).toBe(true); // backed off, not spinning
    // Rider 1 pings again -> eligible.
    expectStatus(await api('POST', `/api/riders/${r1!.id}/location`, { token: r1!.token, body: { lat: o.pickup.lat, lng: o.pickup.lng } }), 202);
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: r1!.id });
  });

  it('ignores out-of-order location fixes but refreshes liveness', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    const t = Date.now();
    expectStatus(await api('POST', `/api/riders/${rd.id}/location`, { token: rd.token, body: { lat: 10.001, lng: 70.001, recorded_at: new Date(t).toISOString() } }), 202);
    const old = await api('POST', `/api/riders/${rd.id}/location`, { token: rd.token, body: { lat: 10.5, lng: 70.5, recorded_at: new Date(t - 10_000).toISOString() } });
    expect(old.body).toMatchObject({ accepted: true, applied: false });
    const p = (await pool.query(`select ST_Y(location::geometry) lat from rider_locations where rider_id=$1`, [rd.id])).rows[0];
    expect(p.lat).toBeCloseTo(10.001, 4);
  });

  it('cancellation releases a reserved offer slot', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    const d = await dispatch(o.id);
    expect(d.result).toBe('offered');
    expect(await riderLoad(a.riders[0]!.id)).toBe(1);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0]!.token, body: { status: 'CANCELLED', reason: 'out of stock' } }), 200);
    expect(await riderLoad(a.riders[0]!.id)).toBe(0);
    const g = (await api('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token })).body;
    expect(g).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUNDED' });
  });
});

describe('payments', () => {
  it('rejects wrong amounts without burning the event id, then accepts the corrected event', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const id = `evt_${randomUUID()}`;
    expect((await pay(o.id, o.total + 1, id)).body.error.code).toBe('AMOUNT_MISMATCH');
    expect((await pay(o.id, o.total, id)).status).toBe(200);
    expect((await pay(o.id, o.total, id)).body.error.code).toBe('DUPLICATE_EVENT');
    expect((await pay(o.id, o.total)).body.error.code).toBe('PAYMENT_ALREADY_PROCESSED');
    const n = (await pool.query(`select count(*) n from payments where order_id=$1`, [o.id])).rows[0].n;
    expect(n).toBe(1);
  });
});
