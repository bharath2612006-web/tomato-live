import { describe, expect, it } from 'vitest';
import { api } from '../helpers';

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
});
