import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { config } from '../../src/config';
import { pool } from '../../src/db/pool';
import { sseConnections } from '../../src/lib/metrics';
import { redis } from '../../src/lib/redis';
import { CH, orderStreamKey } from '../../src/modules/tracking/live';
import { getHub } from '../../src/modules/tracking/hub';
import { publishOrderEta } from '../../src/modules/tracking/snapshot';
import { announceSilentRiders } from '../../src/worker/silence';
import { derivedIdle, drainOutbox } from '../../src/worker/relay';
import { api, actors, dispatch, expectStatus, getApp, openStream, placeOrder, readyOrder, uniqueCenter } from '../helpers';

let base = '';
beforeAll(async () => {
  const app = await getApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => { await (await getApp()).close(); });
const track = (o: { id: string }, token: string, headers?: Record<string, string>) => openStream(base, `/api/orders/${o.id}/track`, token, headers);
const settle = async () => { await drainOutbox(); await derivedIdle(); };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sentStatus = (events: Array<{ event: string; data: any }>) => events.filter((e) => ['order_status', 'order_delivered', 'order_cancelled'].includes(e.event)).map((e) => e.data.status);

async function assigned(near = uniqueCenter()) {
  const a = await actors({ riders: 1, near, radius_m: 300 });
  const [c] = a.customers, [r] = a.restaurants, [rd] = a.riders;
  const o = await readyOrder(c!, r!);
  const d = await dispatch(o.id);
  if (d.result !== 'offered') throw new Error('no offer');
  expectStatus(await api('POST', `/api/riders/${rd!.id}/offers/${d.offer_id}/accept`, { token: rd!.token }), 200);
  const ping = (lat: number) => api('POST', `/api/riders/${rd!.id}/location`, { token: rd!.token, body: { lat, lng: near.lng } });
  return { c: c!, r: r!, rd: rd!, o, near, ping };
}
const ageRider = (id: string, s: number) => pool.query(`update rider_locations set last_seen = clock_timestamp() - make_interval(secs => $2), position_at = clock_timestamp() - make_interval(secs => $2) where rider_id=$1`, [id, s]);
const step = (o: { id: string }, token: string, status: string) => api('POST', `/api/orders/${o.id}/status`, { token, body: { status } });

describe('a rider goes silent while the customer is watching', () => {
  // Real waiting with a short limit: positions must only ever get older by themselves, as in production.
  const LIMIT = config.RIDER_OFFLINE_AFTER_SECONDS;
  afterEach(() => { config.RIDER_OFFLINE_AFTER_SECONDS = LIMIT; });

  it('the open stream loses its arrival time without any ping, and gets it back with the next one', async () => {
    const { c, rd, o, near, ping } = await assigned();
    await settle();
    config.RIDER_OFFLINE_AFTER_SECONDS = 3; // imprecise after a third of it, 1 s
    expectStatus(await ping(near.lat + 0.001), 202);
    const s = track(o, c.token);
    expect((await s.waitFor((e) => e.event === 'snapshot')).data.eta.eta_minutes).toBeGreaterThan(0);
    const ops = openStream(base, '/api/ops/stream', (await admin()).token);
    await ops.waitFor((e) => e.event === 'ready');

    await pause(1300);
    await announceSilentRiders();
    expect((await s.waitFor((e) => e.event === 'eta_updated' && e.data.stale_location === true)).data).toMatchObject({ confidence: 'medium' });

    await pause(2000);
    await announceSilentRiders();
    expect((await s.waitFor((e) => e.event === 'eta_updated' && e.data.eta_minutes === null)).data).toMatchObject({ eta_at: null, confidence: 'none', stale_location: true });
    await ops.waitFor((e) => e.event === 'rider_offline' && e.data.rider_id === rd.id);
    await pause(150);
    const n = s.events.length;
    await announceSilentRiders();
    await pause(150);
    expect(s.events.slice(n)).toEqual([]); // told once, not every few seconds

    expectStatus(await ping(near.lat + 0.002), 202);
    await s.waitFor((e) => s.events.indexOf(e) >= n && e.event === 'eta_updated' && e.data.eta_minutes > 0);
    await Promise.all([s.close(), ops.close()]);
  });

  it('is still announced if the worker was down when it happened', async () => {
    const { rd, o } = await assigned();
    await settle();
    const got: any[] = [];
    const stop = await getHub().subscribe(CH.order(o.id), (m) => got.push(JSON.parse(m)));
    await ageRider(rd.id, 150);
    await announceSilentRiders();
    await vi.waitFor(() => expect(got).toContainEqual(expect.objectContaining({ event: 'eta_updated', data: expect.objectContaining({ eta_minutes: null, stale_location: true }) })));
    await stop();
  });
});

describe('reconnecting and duplicates', () => {
  it('events delivered twice by the relay reach the customer once, live and on replay', async () => {
    const { c, rd, o } = await assigned();
    await settle();
    const s = track(o, c.token);
    const first = await s.waitFor((e) => e.event === 'snapshot');
    expect(first.id).toBeTruthy(); // reconnecting right after the snapshot resumes from it
    expectStatus(await step(o, rd.token, 'PICKED_UP'), 200);
    await settle();
    await s.waitFor((e) => e.event === 'order_status');
    // A worker that crashed after publishing publishes again.
    await pool.query(`update outbox set published_at = null where aggregate_id=$1`, [o.id]);
    await settle();
    await pause(150);
    expect(sentStatus(s.events)).toEqual(['PICKED_UP']);
    await s.close();
    const s2 = track(o, c.token, { 'last-event-id': first.id! });
    await s2.waitFor((e) => e.event === 'snapshot');
    await pause(100);
    expect(s2.events.map((e) => e.event).filter((e) => e !== 'eta_updated' && e !== 'route_updated')).toEqual(['order_status', 'snapshot']);
    await s2.close();
  });

  it('a snapshot is never followed by the events it already includes', async () => {
    const { c, rd, o } = await assigned();
    expectStatus(await step(o, rd.token, 'PICKED_UP'), 200);
    const s = track(o, c.token);                         // connects before the relay has published anything
    expect((await s.waitFor((e) => e.event === 'snapshot')).data.order.status).toBe('PICKED_UP');
    await settle();
    await pause(150);
    expect(sentStatus(s.events)).toEqual([]);
    await s.close();
  });

  it('connecting while the order changes shows every change exactly once and in order', async () => {
    for (let i = 0; i < 8; i++) {
      const { c, rd, o } = await assigned();
      await settle();
      const change = (async () => { await pause(i); expectStatus(await step(o, rd.token, 'PICKED_UP'), 200); await settle(); expectStatus(await step(o, rd.token, 'DELIVERED'), 200); await settle(); })();
      const s = track(o, c.token);
      await s.waitFor((e) => e.event === 'order_delivered');
      await change;
      const snap = s.events.find((e) => e.event === 'snapshot')!.data.order.status;
      const all = [snap, ...sentStatus(s.events)].filter((x, n, l) => x !== l[n - 1]);
      expect(all).toEqual(['READY', 'PICKED_UP', 'DELIVERED'].slice(['READY', 'PICKED_UP', 'DELIVERED'].indexOf(snap)));
      await s.close();
    }
  });

  it('an unusable or expired Last-Event-ID gets a plain snapshot', async () => {
    const { c, o } = await assigned();
    await settle();
    for (const id of ['1700000000000-0', 'nonsense', '-5', '9'.repeat(40), '1']) {
      if (id === '1') await redis.del(orderStreamKey(o.id)); // history expired
      const s = track(o, c.token, { 'last-event-id': id });
      await s.waitFor((e) => e.event === 'snapshot');
      expect([id, s.events[0]!.event]).toEqual([id, 'snapshot']);
      await s.close();
    }
  });

  it('after Redis drops the subscription, open streams are brought up to date', async () => {
    const { c, rd, o } = await assigned();
    await settle();
    const s = track(o, c.token);
    await s.waitFor((e) => e.event === 'snapshot');
    const sub = (getHub() as any).sub;
    sub.disconnect(true); // reconnects by itself; whatever is published meanwhile is lost to it
    expectStatus(await step(o, rd.token, 'PICKED_UP'), 200);
    await settle();
    await s.waitFor((e) => (e.event === 'snapshot' && e.data.order.status === 'PICKED_UP') || (e.event === 'order_status' && e.data.status === 'PICKED_UP'), 8000);
    await s.close();
  });
});

describe('after the end', () => {
  it('a finished order sends its final state, says it is over, and closes', async () => {
    const { c, rd, o, ping, near } = await assigned();
    expectStatus(await step(o, rd.token, 'PICKED_UP'), 200);
    expectStatus(await step(o, rd.token, 'DELIVERED'), 200);
    await settle();
    const s = track(o, c.token);
    const snap = await s.waitFor((e) => e.event === 'snapshot');
    expect(snap.data).toMatchObject({ order: { status: 'DELIVERED' }, rider_location: null, route: null, eta: { stage: 'DONE', eta_minutes: null } });
    await s.waitFor((e) => e.event === 'order_delivered'); // clients stop reconnecting on this
    await ping(near.lat + 0.002);
    await publishOrderEta(o.id);
    // A job delayed since before the delivery:
    await redis.publish(CH.order(o.id), JSON.stringify({ event: 'eta_updated', order_seq: 1, fix: 1, data: { eta_minutes: 4 } }));
    await pause(200);
    expect(s.events.filter((e) => ['eta_updated', 'rider_location', 'route_updated'].includes(e.event))).toEqual([]);
    await s.close();
  });
});

describe('a shared trip', () => {
  it('each customer is told the trip is shared, and nothing about the other customer', async () => {
    const near = uniqueCenter();
    const a = await actors({ riders: 1, customers: 2, near, radius_m: 300 });
    const [c1, c2] = a.customers, [r] = a.restaurants, [rd] = a.riders;
    const orders = [];
    for (const [i, c] of [c1!, c2!].entries()) {
      const o = await readyOrder(c, r!, { delivery_location: { lat: near.lat + 0.01 + i * 0.001, lng: near.lng }, delivery_address: `Secret address ${i}`, notes: `Secret note ${i}` });
      const d = await dispatch(o.id);
      if (d.result !== 'offered') throw new Error('no offer');
      expectStatus(await api('POST', `/api/riders/${rd!.id}/offers/${d.offer_id}/accept`, { token: rd!.token }), 200);
      orders.push(o);
    }
    await settle();
    const s = track(orders[0]!, c1!.token);
    const snap = await s.waitFor((e) => e.event === 'snapshot');
    expect(snap.data.eta).toMatchObject({ batched: true, note: expect.stringMatching(/shared.*another stop/) });
    expectStatus(await api('POST', `/api/riders/${rd!.id}/location`, { token: rd!.token, body: { lat: near.lat + 0.001, lng: near.lng } }), 202);
    await s.waitFor((e) => e.event === 'rider_location');
    const text = JSON.stringify(s.events);
    for (const secret of [orders[1]!.id, c2!.id, 'Secret address 1', 'Secret note 1', String(orders[1]!.dropoff.lat)]) expect(text).not.toContain(secret);
    await s.close();
  });
});

describe('stream resources', () => {
  it('closing a stream frees its subscription, its timers and its place in the count', async () => {
    const { c, o } = await assigned();
    await settle();
    const open = async () => (await sseConnections.get()).values.reduce((n, v) => n + v.value, 0);
    await vi.waitFor(async () => expect(await open()).toBe(0));
    const before = getHub().channelCount;
    const all = await Promise.all(Array.from({ length: 20 }, async () => { const s = track(o, c.token); await s.waitFor((e) => e.event === 'snapshot'); return s; }));
    expect(getHub().channelCount).toBe(before + 1); // one Redis subscription however many viewers
    expect(await open()).toBe(20);
    const early = Array.from({ length: 10 }, () => track(o, c.token)); // gone before their snapshot is ready
    await Promise.all(early.map((s) => s.close()));
    await Promise.all(all.map((s) => s.close()));
    await vi.waitFor(async () => { expect(await open()).toBe(0); expect(getHub().channelCount).toBe(before); });
  });

  it('one account cannot hold more than its share of streams; closing one makes room; others are not affected', async () => {
    const limit = config.SSE_MAX_PER_USER;
    config.SSE_MAX_PER_USER = 3;
    try {
      const { c, r, o } = await assigned();
      const mine = Array.from({ length: 3 }, () => track(o, c.token));
      for (const s of mine) await s.waitFor((e) => e.event === 'snapshot');
      const refused = await track(o, c.token).ready;
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(((await refused.json()) as any).error).toMatchObject({ code: 'TOO_MANY_STREAMS', details: { limit: 3 } });
      const theirs = track(o, r.token);
      await theirs.waitFor((e) => e.event === 'snapshot');
      await mine[0]!.close();
      await vi.waitFor(async () => { const s = track(o, c.token); expect((await s.ready).status).toBe(200); mine.push(s); });
      await Promise.all([...mine, theirs].map((s) => s.close()));
    } finally { config.SSE_MAX_PER_USER = limit; }
  });

  it('a full process answers 503 so the client tries again elsewhere', async () => {
    const limit = config.SSE_MAX_CONNECTIONS;
    const { c, o } = await assigned();
    try {
      config.SSE_MAX_CONNECTIONS = 0;
      const res = await track(o, c.token).ready;
      expect([res.status, ((await res.json()) as any).error.code]).toEqual([503, 'OVERLOADED']);
    } finally { config.SSE_MAX_CONNECTIONS = limit; }
  });
});

async function admin() {
  const { signToken } = await import('../../src/modules/auth/auth');
  const id = (await pool.query(`insert into users(role, name, email) values ('ADMIN','Ops',$1) returning id`, [`ops-${randomUUID()}@test.local`])).rows[0].id;
  return { id, token: await signToken({ id, role: 'ADMIN' }) };
}
