import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/app';
import { LIMITS } from '../../src/lib/ratelimit';
import { rateLimitFallback } from '../../src/lib/metrics';
import { redis } from '../../src/lib/redis';
import { signToken } from '../../src/modules/auth/auth';
import { api, actors, dispatch, expectStatus, placeOrder, readyOrder, uniqueCenter } from '../helpers';
import { randomUUID } from 'node:crypto';

afterEach(() => { vi.restoreAllMocks(); });
const restore = new Map<string, number>();
/** The real limits allow a whole evaluation from one account; tests lower the one they are about. */
const lower = (bucket: keyof typeof LIMITS, limit: number) => { restore.set(bucket, LIMITS[bucket].limit); (LIMITS[bucket] as { limit: number }).limit = limit; };
afterEach(() => { for (const [b, l] of restore) (LIMITS[b as keyof typeof LIMITS] as { limit: number }).limit = l; restore.clear(); });
const zero = '00000000-0000-4000-8000-000000000000';

describe('rate limits', () => {
  it('cover polling, accepts, rejects, status changes, reads, availability, streams and operations, each per account', async () => {
    const a = await actors({ riders: 2, customers: 2, restaurants: 2, near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const admin = await Promise.all([1, 2].map(async () => signToken({ id: randomUUID(), role: 'ADMIN' })));
    const [r1, r2] = a.riders, [c1, c2] = a.customers, [k1, k2] = a.restaurants;
    const cases: Array<[keyof typeof LIMITS, (who: 0 | 1) => Promise<{ status: number; body: any; headers: any }>]> = [
      ['offerPolls', (w) => api('GET', `/api/riders/${[r1, r2][w]!.id}/offers`, { token: [r1, r2][w]!.token })],
      ['offerAnswers', (w) => api('POST', `/api/riders/${[r1, r2][w]!.id}/offers/${zero}/accept`, { token: [r1, r2][w]!.token })],
      ['availability', (w) => api('POST', `/api/riders/${[r1, r2][w]!.id}/availability`, { token: [r1, r2][w]!.token, body: { online: true } })],
      ['orderStatus', (w) => api('POST', `/api/orders/${o.id}/status`, { token: [k1, k2][w]!.token, body: { status: 'READY' } })],
      ['orderReads', (w) => api('GET', `/api/orders/${o.id}`, { token: [c1, c2][w]!.token })],
      ['streams', (w) => api('GET', `/api/orders/${zero}/track`, { token: [c1, c2][w]!.token })],
      ['operations', (w) => api('GET', '/api/ops/overview', { token: admin[w]! })],
    ];
    for (const [bucket, call] of cases) {
      lower(bucket, 2);
      expect([(await call(0)).status, (await call(0)).status], bucket).not.toContain(429);
      const third = await call(0);
      expect([bucket, third.status, third.body.error.code]).toEqual([bucket, 429, 'RATE_LIMITED']);
      expect(third.body.error).toMatchObject({ message: expect.any(String), request_id: expect.any(String), details: { bucket, limit: 2 } });
      expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
      expect((await call(1)).status, `${bucket}: another account from the same address`).not.toBe(429);
    }
    lower('offerAnswers', 1); // accept and reject share one allowance
    expect((await api('POST', `/api/riders/${r2!.id}/offers/${zero}/reject`, { token: r2!.token })).status).toBe(429);
  });

  it('leave room for a whole evaluation driven by one account of each kind', () => {
    const perMinute = (b: keyof typeof LIMITS) => (LIMITS[b].limit * 60) / LIMITS[b].windowSec;
    expect(perMinute('orderCreate')).toBeGreaterThanOrEqual(300 + 100);   // 300 orders and 100 repeats of one key within a minute
    expect(perMinute('orderStatus')).toBeGreaterThanOrEqual(300 * 2 * 2); // one kitchen: ACCEPTED and READY for all, each sent twice
    expect(perMinute('orderReads')).toBeGreaterThanOrEqual(300 * 60);     // one customer polling 300 orders every second
    expect(perMinute('offerPolls')).toBeGreaterThanOrEqual(60 * 20);      // one rider polling 20 times a second
    expect(perMinute('streams')).toBeGreaterThanOrEqual(300 * 2);         // 300 streams, all reconnecting once
    expect(perMinute('location')).toBeGreaterThanOrEqual(12 * 10);        // ten times the normal ping rate
    for (const b of ['orderCreate', 'orderStatus', 'orderReads', 'offerPolls', 'offerAnswers', 'location', 'streams', 'availability', 'operations'] as const) expect(LIMITS[b].by).toBe('actor');
  });

  it('are shared by all API replicas', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    const replicas = await Promise.all([buildApp(), buildApp()]);
    lower('availability', 6);
    const got: number[] = [];
    for (let i = 0; i < 8; i++) got.push((await replicas[i % 2]!.inject({ method: 'POST', url: `/api/riders/${rd.id}/availability`, headers: { authorization: `Bearer ${rd.token}` }, payload: { online: true } })).statusCode);
    expect(got.slice(0, 6)).not.toContain(429);
    expect(got.slice(6)).toEqual([429, 429]);
    await Promise.all(replicas.map((r) => r.close()));
  });

  it('keep working in each process, and say so, while Redis is away; requests are not held up', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    lower('availability', 3);
    const count = async () => (await rateLimitFallback.get()).values.reduce((n, v) => n + v.value, 0);
    const before = await count();
    vi.spyOn(redis, 'eval').mockImplementation((() => new Promise(() => undefined)) as any); // accepts the command, never answers
    const t = Date.now();
    const got: number[] = [];
    for (let i = 0; i < 5; i++) got.push((await api('POST', `/api/riders/${rd.id}/availability`, { token: rd.token, body: { online: true } })).status);
    expect(got.slice(0, 3)).not.toContain(429);
    expect(got.slice(3)).toEqual([429, 429]);
    expect(Date.now() - t).toBeLessThan(3000);
    expect(await count()).toBeGreaterThan(before);
  });

  it('do not get in the way of 100 riders behind one address accepting and polling at once', async () => {
    const near = uniqueCenter();
    const a = await actors({ riders: 100, customers: 1, near });
    const orders = [];
    for (let i = 0; i < 5; i++) orders.push(await readyOrder(a.customers[0]!, a.restaurants[0]!));
    for (const o of orders) expect((await dispatch(o.id)).result).toBe('offered');
    const polls = await Promise.all(a.riders.flatMap((r) => [1, 2, 3].map(() => api('GET', `/api/riders/${r.id}/offers`, { token: r.token }))));
    expect(new Set(polls.map((p) => p.status))).toEqual(new Set([200]));
    for (const p of polls.filter((_, i) => i % 3 === 0)) for (const of of p.body.offers) {
      const rider = a.riders[Math.floor(polls.indexOf(p) / 3)]!;
      expectStatus(await api('POST', `/api/riders/${rider.id}/offers/${of.offer_id}/accept`, { token: rider.token }), 200);
    }
  });
});
