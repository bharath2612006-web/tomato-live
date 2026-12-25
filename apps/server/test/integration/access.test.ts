import { describe, expect, it } from 'vitest';
import { api, actors, getApp, uniqueCenter } from '../helpers';

/** Everything else needs a token. Adding a route here is a decision, not an accident. */
const PUBLIC = new Set([
  'GET /', 'GET /openapi.json', 'GET /health', 'GET /health/live', 'GET /health/ready', 'GET /metrics',
  'POST /api/auth/login', 'POST /api/auth/register', 'POST /api/auth/google', 'GET /api/auth/options', 'POST /api/auth/refresh', 'POST /api/auth/logout',
  'GET /api/restaurants', 'GET /api/restaurants/{id}', 'POST /api/eval/actors', 'POST /api/payments/webhook',
]);
const id = '00000000-0000-4000-8000-000000000000';
type Op = { method: 'GET' | 'POST'; path: string; key: string; summary: string };
async function operations(): Promise<Op[]> {
  const { paths } = (await api('GET', '/docs/json')).body;
  return Object.entries<any>(paths).flatMap(([path, ops]) => Object.entries<any>(ops).map(([m, op]) => ({
    method: m.toUpperCase() as Op['method'], key: `${m.toUpperCase()} ${path}`, path: path.replace('/ops/outbox/{id}', '/ops/outbox/1').replace(/\{\w+\}/g, id), summary: op.summary,
  })));
}

describe('access to every route', () => {
  it('the documentation lists every route the server has', async () => {
    const documented = new Set((await operations()).map((o) => o.key.replace(/\{(\w+)\}/g, ':$1')));
    const real: string[] = [];
    const parents: string[] = [];
    for (const line of (await getApp()).printRoutes({ commonPrefix: false }).split('\n')) {
      const m = /^([\s│├└─]*)(\S+)(?: \(([A-Z, ]+)\))?/.exec(line);
      if (!m) continue;
      const depth = m[1]!.length / 4;
      parents[depth] = m[2]!;
      const path = parents.slice(1, depth + 1).join('').replace(/\/$/, '') || '/';
      for (const method of (m[3] ?? '').split(', ')) if (method === 'GET' || method === 'POST') real.push(`${method} ${path}`);
    }
    const undocumented = real.filter((r) => r.includes('/api/') && !documented.has(r));
    expect(real.filter((r) => r.includes('/api/')).length).toBeGreaterThan(35);
    expect(undocumented).toEqual([]);
  });

  it('answers 401 without a token, and with a broken one, unless it is meant to be public', async () => {
    const open: string[] = [];
    for (const o of await operations()) {
      if (PUBLIC.has(o.key)) continue;
      for (const token of [undefined, 'broken.token.here']) {
        const r = await api(o.method, o.path, { token, ...(o.method === 'POST' ? { body: {} } : {}) });
        if (r.status !== 401 || !r.body.error?.request_id) open.push(`${o.key} -> ${r.status}`);
      }
    }
    expect(open).toEqual([]);
  });

  it('operations and simulation are for administrators only', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const allowed: string[] = [];
    const ops = (await operations()).filter((o) => /^\/api\/(ops|sim)\//.test(o.path));
    expect(ops.length).toBeGreaterThan(15);
    for (const o of ops) for (const who of [a.customers[0]!, a.restaurants[0]!, a.riders[0]!]) {
      const r = await api(o.method, o.path, { token: who.token, ...(o.method === 'POST' ? { body: {} } : {}) });
      if (r.status !== 403) allowed.push(`${o.key} -> ${r.status}`);
    }
    expect(allowed).toEqual([]);
  });

  it('riders act only as themselves, and customers and kitchens never as riders', async () => {
    const a = await actors({ riders: 2, near: uniqueCenter() });
    const [me, other] = a.riders;
    const bodies: Record<string, unknown> = { location: { lat: 12, lng: 77 }, availability: { online: true } };
    for (const [method, tail] of [['POST', 'location'], ['POST', 'availability'], ['GET', 'offers'], ['GET', 'navigation'], ['POST', `offers/${id}/accept`], ['POST', `offers/${id}/reject`]] as const) {
      for (const token of [me!.token, a.customers[0]!.token, a.restaurants[0]!.token]) {
        const r = await api(method, `/api/riders/${other!.id}/${tail}`, { token, ...(method === 'POST' ? { body: bodies[tail] ?? {} } : {}) });
        expect([tail, r.status]).toEqual([tail, 403]);
      }
    }
  });
});
