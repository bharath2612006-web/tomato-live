/**
 * Overload test: open-loop rider pings plus a burst of READY orders against CPU-limited
 * containers (see overload.sh). Reports status codes and latency per endpoint and how far the
 * transactional outbox falls behind.
 *   API_URL, DATABASE_URL, RIDERS, PING_MS, ORDERS_PER_S, SECONDS
 */
import { createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const pg = require('pg');

const API = process.env.API_URL ?? 'http://localhost:4180';
const N = Number(process.env.RIDERS ?? 300);
const PING_MS = Number(process.env.PING_MS ?? 1000);
const OPS = Number(process.env.ORDERS_PER_S ?? 6);
const SECONDS = Number(process.env.SECONDS ?? 40);
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = {};
async function call(kind, method, path, token, body, headers = {}) {
  const s = (stats[kind] ??= { n: 0, codes: {}, ms: [], retry_after: 0 });
  const t = performance.now();
  s.n++;
  let status = 0, data = null;
  try {
    const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const r = await fetch(API + path, { method, body: raw, signal: AbortSignal.timeout(60_000), headers: { ...(raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    status = r.status;
    if (status === 503 && r.headers.get('retry-after')) s.retry_after++;
    data = await r.json().catch(() => null);
  } catch (e) { status = e.name === 'TimeoutError' ? 'timeout' : `network:${e.cause?.code ?? e.cause?.message ?? e.message}`; }
  s.codes[status] = (s.codes[status] ?? 0) + 1;
  s.ms.push(performance.now() - t);
  return { status, data };
}
const pct = (a, p) => { const x = [...a].sort((i, j) => i - j); return x.length ? Math.round(x[Math.min(x.length - 1, Math.floor(x.length * p))]) : null; };

const near = { lat: 12.9716, lng: 77.5946 };
const made = await call('actors', 'POST', '/api/eval/actors', null, { riders: N, restaurants: 10, customers: 100, near, rider_capacity: 2 });
if (made.status !== 201) { console.error('actor creation failed', made.status, JSON.stringify(made.data)); process.exit(1); }
const actors = made.data;
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const lag = []; let sampling = true;
const sampler = (async () => {
  while (sampling) {
    const r = (await db.query(`select count(*)::int n, coalesce(max(extract(epoch from clock_timestamp()-created_at)),0)::float8 age from outbox where published_at is null`)).rows[0];
    lag.push({ t: Date.now(), ...r }); await sleep(500);
  }
})();

const end = Date.now() + SECONDS * 1000;
const inflight = new Set();
const track = (p) => { inflight.add(p); p.finally(() => inflight.delete(p)); };
const accepted = new Map(); let doubles = 0;
const rider = async (r, i) => {
  await sleep((i / N) * PING_MS);
  let k = 0; const seen = new Set();
  while (Date.now() < end) {
    const p = { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 };
    track(call('location', 'POST', `/api/riders/${r.id}/location`, r.token, p));
    if (k++ % 3 === 0) track((async () => {
      const o = await call('offers', 'GET', `/api/riders/${r.id}/offers`, r.token);
      for (const f of o.data?.offers ?? []) {
        if (seen.has(f.offer_id)) continue; seen.add(f.offer_id);
        const a = await call('accept', 'POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
        if (a.status === 200) { if (accepted.has(f.order_id) && accepted.get(f.order_id) !== r.id) doubles++; accepted.set(f.order_id, r.id); }
      }
    })());
    await sleep(PING_MS);
  }
};
let ready = 0;
const order = async (i) => {
  const c = actors.customers[i % 100], rs = actors.restaurants[i % 10];
  const o = await call('order', 'POST', '/api/orders', c.token, { restaurant_id: rs.id }, { 'idempotency-key': randomUUID() });
  if (o.status !== 201) return;
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.data.id, amount: o.data.total } });
  const t = Math.floor(Date.now() / 1000);
  const w = await call('webhook', 'POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  if (w.status !== 200) return;
  for (const status of ['ACCEPTED', 'READY']) if ((await call('status', 'POST', `/api/orders/${o.data.id}/status`, rs.token, { status })).status !== 200) return;
  ready++;
};
const riders = actors.riders.map(rider);
for (let i = 0; Date.now() < end; i++) { track(order(i)); await sleep(1000 / OPS); }
await Promise.all(riders); while (inflight.size) await Promise.all(inflight);
const loadDone = Date.now(); let drain = null;
while (Date.now() - loadDone < 60_000) { if (lag.at(-1)?.n === 0 && lag.at(-1).t > loadDone) { drain = (lag.at(-1).t - loadDone) / 1000; break; } await sleep(250); }
sampling = false; await sampler; await db.end();
const out = Object.fromEntries(Object.entries(stats).map(([k, s]) => [k, { n: s.n, codes: s.codes, p50_ms: pct(s.ms, .5), p95_ms: pct(s.ms, .95), p99_ms: pct(s.ms, .99) }]));
const fiveHundreds = Object.values(stats).reduce((a, s) => a + (s.codes[500] ?? 0), 0);
console.log(JSON.stringify({ config: { riders: N, ping_ms: PING_MS, orders_per_s: OPS, seconds: SECONDS }, endpoints: out, http_500: fiveHundreds, orders_ready: ready, orders_accepted: accepted.size, double_accepts: doubles,
  outbox: { max_backlog: Math.max(...lag.map((l) => l.n)), max_age_s: Math.round(Math.max(...lag.map((l) => l.age)) * 10) / 10, drained_after_load_s: drain } }, null, 1));
