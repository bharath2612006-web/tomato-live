import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { api, actors, dispatch, expectStatus, pay, placeOrder, readyOrder, signed, uniqueCenter } from '../helpers';

const secretKey = new TextEncoder().encode('test-secret-test-secret-test-secret');

describe('authentication', () => {
  it('rejects missing, malformed, forged and expired tokens with the standard error shape', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const missing = await api('GET', `/api/orders/${o.id}`);
    expect(missing.status).toBe(401);
    expect(missing.body.error).toMatchObject({ code: 'UNAUTHORIZED', message: expect.any(String), request_id: expect.any(String), details: {} });
    expect((await api('GET', `/api/orders/${o.id}`, { token: 'not.a.jwt' })).body.error.code).toBe('INVALID_TOKEN');
    const forged = await new SignJWT({ role: 'ADMIN' }).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setIssuer('tomato-live').setExpirationTime('1h').sign(new TextEncoder().encode('attacker-secret-attacker-secret'));
    expect((await api('GET', `/api/orders/${o.id}`, { token: forged })).status).toBe(401);
    const expired = await new SignJWT({ role: 'CUSTOMER' }).setProtectedHeader({ alg: 'HS256' }).setSubject(a.customers[0]!.id).setIssuer('tomato-live').setIssuedAt(Math.floor(Date.now() / 1000) - 7200).setExpirationTime(Math.floor(Date.now() / 1000) - 3600).sign(secretKey);
    expect((await api('GET', `/api/orders/${o.id}`, { token: expired })).body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('login works for seeded-style accounts and rejects bad passwords uniformly', async () => {
    const email = `u${Date.now()}@test.local`;
    expectStatus(await api('POST', '/api/auth/register', { body: { email, password: 'longpassword', name: 'T' } }), 201);
    expect((await api('POST', '/api/auth/login', { body: { email, password: 'longpassword' } })).body.access_token).toBeTruthy();
    expect((await api('POST', '/api/auth/login', { body: { email, password: 'wrong-password' } })).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await api('POST', '/api/auth/login', { body: { email: 'nobody@x.io', password: 'whatever1' } })).body.error.code).toBe('INVALID_CREDENTIALS');
  });
});

describe('authorization and ownership (IDOR)', () => {
  it('enforces roles and resource ownership everywhere', async () => {
    const a = await actors({ riders: 2, customers: 2, near: uniqueCenter() });
    const [c1, c2] = a.customers, [r1, r2] = a.riders, [rest] = a.restaurants;
    const o = await readyOrder(c1!, rest!);
    // Other customer cannot see, track, cancel, or ask support about it.
    expect((await api('GET', `/api/orders/${o.id}`, { token: c2!.token })).status).toBe(404);
    expect((await api('GET', `/api/orders/${o.id}/track`, { token: c2!.token })).status).toBe(404);
    expect((await api('POST', `/api/orders/${o.id}/status`, { token: c2!.token, body: { status: 'CANCELLED' } })).status).toBe(404);
    expect((await api('POST', '/api/support/ask', { token: c2!.token, body: { question: 'where is it', order_id: o.id } })).status).toBe(404);
    // Customers cannot create actors' resources of other roles.
    expect((await api('POST', '/api/orders', { token: r1!.token, body: { restaurant_id: rest!.id }, headers: { 'idempotency-key': randomUUID() } })).status).toBe(403);
    expect((await api('POST', `/api/riders/${r1!.id}/location`, { token: c1!.token, body: { lat: 1, lng: 1 } })).status).toBe(403);
    // Riders: only their own location, offers and accepts.
    expect((await api('POST', `/api/riders/${r1!.id}/location`, { token: r2!.token, body: { lat: 1, lng: 1 } })).status).toBe(403);
    expect((await api('GET', `/api/riders/${r1!.id}/offers`, { token: r2!.token })).status).toBe(403);
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('expected an offer');
    const owner = a.riders.find((r) => r.id === d.rider_id)!;
    const other = a.riders.find((r) => r.id !== d.rider_id)!;
    expect((await api('POST', `/api/riders/${other.id}/offers/${d.offer_id}/accept`, { token: other.token })).status).toBe(404);
    expect((await api('POST', `/api/riders/${owner.id}/offers/${d.offer_id}/accept`, { token: other.token })).status).toBe(403);
    expectStatus(await api('POST', `/api/riders/${owner.id}/offers/${d.offer_id}/accept`, { token: owner.token }), 200);
    // Unassigned rider cannot move the order.
    expect((await api('POST', `/api/orders/${o.id}/status`, { token: other.token, body: { status: 'PICKED_UP' } })).status).toBe(404);
    // Ops endpoints are admin-only.
    expect((await api('GET', '/api/ops/overview', { token: c1!.token })).status).toBe(403);
    expect((await api('GET', '/api/ops/invariants', { token: owner.token })).status).toBe(403);
  });
});

describe('validation', () => {
  it('returns 400 VALIDATION_ERROR with field details', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const bad = await api('POST', `/api/riders/${a.riders[0]!.id}/location`, { token: a.riders[0]!.token, body: { lat: 123, lng: 'x' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    expect(bad.body.error.details.issues.map((i: any) => i.path)).toEqual(expect.arrayContaining(['lat', 'lng']));
    expect((await api('POST', '/api/orders', { token: a.customers[0]!.token, body: { restaurant_id: 'nope' }, headers: { 'idempotency-key': 'k1' } })).status).toBe(400);
    expect((await api('POST', '/api/orders', { token: a.customers[0]!.token, body: { restaurant_id: a.restaurants[0]!.id } })).body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await api('GET', '/api/orders/not-a-uuid', { token: a.customers[0]!.token })).status).toBe(400);
    expect((await api('GET', '/api/nope')).body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('payment webhook security', () => {
  it('rejects forged, stale, malformed and replayed webhooks with no side effects', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const ev = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
    const forged = signed(ev, { secret: 'whsec_guess' });
    expect((await api('POST', '/api/payments/webhook', { raw: forged.raw, headers: { 'x-signature': forged.header } })).status).toBe(401);
    const stale = signed(ev, { t: Math.floor(Date.now() / 1000) - 600 });
    expect((await api('POST', '/api/payments/webhook', { raw: stale.raw, headers: { 'x-signature': stale.header } })).body.error.code).toBe('STALE_TIMESTAMP');
    expect((await api('POST', '/api/payments/webhook', { raw: JSON.stringify(ev), headers: { 'x-signature': 'v1=abc' } })).status).toBe(400);
    expect((await api('POST', '/api/payments/webhook', { raw: JSON.stringify(ev) })).body.error.code).toBe('MISSING_SIGNATURE');
    // Signed over different bytes than sent (re-serialised body) -> rejected.
    const good = signed(ev);
    expect((await api('POST', '/api/payments/webhook', { raw: JSON.stringify(ev, null, 1), headers: { 'x-signature': good.header } })).status).toBe(401);
    // None of the above changed the order; the forged attempts did not burn the event id.
    expect((await api('GET', `/api/orders/${o.id}`, { token: a.customers[0]!.token })).body.payment_status).toBe('PENDING');
    expect((await api('POST', '/api/payments/webhook', { raw: good.raw, headers: { 'x-signature': good.header } })).status).toBe(200);
    const replay = await api('POST', '/api/payments/webhook', { raw: good.raw, headers: { 'x-signature': good.header } });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('DUPLICATE_EVENT');
    // Pretty-printed body signed correctly is accepted (we verify raw bytes, not re-serialised JSON).
    const o2 = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const pretty = signed(JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o2.id, amount: o2.total } }, null, 2));
    expect((await api('POST', '/api/payments/webhook', { raw: pretty.raw, headers: { 'x-signature': pretty.header } })).status).toBe(200);
  });

  it('handles unknown orders and unsupported event types', async () => {
    const s = signed({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: randomUUID(), amount: 100 } });
    expect((await api('POST', '/api/payments/webhook', { raw: s.raw, headers: { 'x-signature': s.header } })).body.error.code).toBe('ORDER_NOT_FOUND');
    const t = signed({ id: `evt_${randomUUID()}`, type: 'charge.disputed', data: { order_id: randomUUID(), amount: 100 } });
    expect((await api('POST', '/api/payments/webhook', { raw: t.raw, headers: { 'x-signature': t.header } })).body.error.code).toBe('UNSUPPORTED_EVENT_TYPE');
  });
});

describe('rate limiting', () => {
  it('limits support requests per customer with 429 + Retry-After, without affecting other customers', async () => {
    const a = await actors({ customers: 2, near: uniqueCenter() });
    const [c1, c2] = a.customers;
    await placeOrder(c1!.token, a.restaurants[0]!.id);
    const results = [];
    for (let i = 0; i < 24; i++) results.push(await api('POST', '/api/support/ask', { token: c1!.token, body: { question: 'where is my order?' } }));
    const limited = results.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited[0]!.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited[0]!.headers['retry-after'])).toBeGreaterThan(0);
    expect((await api('POST', '/api/support/ask', { token: c2!.token, body: { question: 'where is my order?' } })).status).toBe(200);
  });

  it('per-IP limits cannot be dodged by spoofing X-Forwarded-For (TRUST_PROXY off by default)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) {
      const r = await api('POST', '/api/auth/login', {
        body: { email: 'nobody@example.com', password: 'wrong-password' },
        headers: { 'x-forwarded-for': `10.9.${i}.1` },
        remoteAddress: '192.0.2.77', // own address so other tests' logins are unaffected
      });
      statuses.push(r.status);
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });

  it('never throttles a rider pinging every 5 s', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const rd = a.riders[0]!;
    // 24 pings = two minutes of normal traffic, sent back-to-back.
    for (let i = 0; i < 24; i++) expect((await api('POST', `/api/riders/${rd.id}/location`, { token: rd.token, body: { lat: 10, lng: 70 } })).status).toBe(202);
  });
});
