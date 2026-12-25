import { describe, expect, it } from 'vitest';
import { LIMITS } from '../../src/lib/ratelimit';
import { api, expectStatus, signed } from '../helpers';

describe('OpenAPI document', () => {
  it('is served at /docs/json and at the common /openapi.json', async () => {
    const [a, b] = [await api('GET', '/docs/json'), await api('GET', '/openapi.json')];
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
  });

  it('lists a success and the shared error shape for every API operation', async () => {
    const { paths } = (await api('GET', '/docs/json')).body;
    const missing: string[] = [];
    for (const [path, ops] of Object.entries<any>(paths)) {
      if (!path.startsWith('/api/')) continue;
      for (const [method, op] of Object.entries<any>(ops)) {
        const codes = Object.keys(op.responses);
        const need = [...(op.security ? ['401'] : []), ...(op.requestBody || path.includes('{') ? ['400'] : [])];
        if (!codes.some((c) => c.startsWith('2')) || need.some((c) => !codes.includes(c))) missing.push(`${method} ${path}: ${codes}`);
        for (const c of codes.filter((x) => x >= '400')) {
          expect(op.responses[c].content['application/json'].schema.properties.error.required, `${method} ${path} ${c}`).toEqual(['code', 'message', 'request_id', 'details']);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('documents what the API really answers for a reused Idempotency-Key and a late accept', async () => {
    const { paths } = (await api('GET', '/docs/json')).body;
    const create = paths['/api/orders'].post;
    expect(create.responses['409'].description).toMatch(/IDEMPOTENCY_KEY_REUSED/);
    expect(JSON.stringify(create)).not.toMatch(/different payload returns 422/);
    expect(paths['/api/riders/{id}/offers/{offerId}/accept'].post.responses['409'].description).toMatch(/OFFER_EXPIRED/);
  });

  it('has examples that work when sent as they are, with the real ids filled in', async () => {
    const { paths } = (await api('GET', '/docs/json')).body;
    const send = async (path: string, o: { url?: string; token?: string; ids?: object; sign?: boolean; headers?: Record<string, string>; method?: 'get' | 'post' } = {}) => {
      const op = paths[path][o.method ?? 'post'];
      const example = op.requestBody?.content['application/json'].schema.example;
      const body = example && { ...example, ...o.ids, ...(example.data ? { data: { ...example.data, ...o.ids } } : {}) };
      const { raw, header } = o.sign ? signed(body) : { raw: undefined, header: undefined };
      const r = await api((o.method ?? 'post').toUpperCase(), o.url ?? path, { token: o.token, ...(raw ? { raw } : { body }), headers: { ...(header ? { 'x-signature': header } : {}), ...o.headers } });
      const [code, documented] = Object.entries<any>(op.responses).find(([c]) => c.startsWith('2'))!;
      expectStatus(r, Number(code));
      expect(Object.keys(r.body), path).toEqual(expect.arrayContaining(Object.keys(documented.content['application/json'].schema.example)));
      return r.body;
    };
    const a = await send('/api/eval/actors');
    expect([a.riders.length, a.restaurants.length, a.customers.length]).toEqual([100, 10, 200]);
    const [customer, kitchen, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    const order = await send('/api/orders', { token: customer.token, ids: { restaurant_id: kitchen.id }, headers: { 'idempotency-key': 'docs-example' } });
    await send('/api/payments/webhook', { sign: true, ids: { order_id: order.id } });
    expect(await send('/api/orders/{id}/status', { url: `/api/orders/${order.id}/status`, token: kitchen.token })).toMatchObject({ status: 'ACCEPTED' });
    await send('/api/orders/{id}', { method: 'get', url: `/api/orders/${order.id}`, token: customer.token });
    await send('/api/riders/{id}/location', { url: `/api/riders/${rider.id}/location`, token: rider.token });
    await send('/api/riders/{id}/offers', { method: 'get', url: `/api/riders/${rider.id}/offers`, token: rider.token });
    await send('/api/support/ask', { token: customer.token, ids: { order_id: order.id } });
  });

  it('describes the live stream: its type, how to resume it and its limits', async () => {
    const { get } = (await api('GET', '/docs/json')).body.paths['/api/orders/{id}/track'];
    expect(Object.keys(get.responses['200'].content)).toEqual(['text/event-stream']);
    expect(get.parameters).toContainEqual(expect.objectContaining({ name: 'last-event-id', in: 'header', required: false }));
    expect(get.responses['429'].description).toMatch(/TOO_MANY_STREAMS/);
    expect(get.responses).toHaveProperty('503');
  });

  it('names the limit of every route that has one', async () => {
    const { paths } = (await api('GET', '/docs/json')).body;
    const limit = (method: string, path: string) => paths[path][method].responses['429']?.description;
    for (const [method, path, bucket] of [
      ['post', '/api/orders', 'orderCreate'], ['post', '/api/orders/{id}/status', 'orderStatus'], ['get', '/api/orders/{id}', 'orderReads'],
      ['post', '/api/riders/{id}/location', 'location'], ['get', '/api/riders/{id}/offers', 'offerPolls'], ['post', '/api/riders/{id}/offers/{offerId}/accept', 'offerAnswers'],
      ['post', '/api/eval/actors', 'evalActors'], ['post', '/api/payments/webhook', 'webhook'], ['post', '/api/support/ask', 'support'],
      ['post', '/api/auth/login', 'auth'], ['get', '/api/ops/overview', 'operations'],
    ] as const) expect(limit(method, path), `${method} ${path}`).toContain(`${LIMITS[bucket].limit} per minute`);
  });
});
