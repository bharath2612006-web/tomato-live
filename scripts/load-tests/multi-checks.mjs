// Cross-instance checks. Started by scripts/load-tests/multi-instance.sh inside the compose network, where it finds each
// API instance by name, or by bench.ts with --replicas, which names them in API_NODES (no balancer there).
import { createHmac, randomUUID } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
const nodes = process.env.API_NODES?.split(',') ?? (await resolve4('api')).sort().map((ip) => `http://${ip}:4100`);
if (nodes.length < 2) { console.error('need at least 2 API instances, found', nodes); process.exit(2); }
const [A, B] = nodes;
const LB = process.env.API_NODES ? A : 'http://balancer:4100';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (base, method, path, { t, b, h = {}, raw } = {}) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}), ...h }, body: raw ?? (b === undefined ? undefined : JSON.stringify(b)) });
  return { s: r.status, body: await r.json().catch(() => null), by: r.headers.get('x-served-by') };
};
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`); };
const sign = (event) => { const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000); return { raw, h: { 'x-signature': `t=${t},v1=${createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex')}` } }; };
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(100); } };

/** SSE reader against one chosen instance; keeps every event with its arrival time. */
function stream(base, path, token, lastId) {
  const ctrl = new AbortController(), events = [];
  const done = (async () => {
    const r = await fetch(base + path, { headers: { authorization: `Bearer ${token}`, ...(lastId ? { 'last-event-id': lastId } : {}) }, signal: ctrl.signal });
    let buf = '';
    for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const f = Object.fromEntries(buf.slice(0, i).split('\n').filter((l) => /^(event|data|id):/.test(l)).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
        if (f.data) events.push({ event: f.event, id: f.id, data: JSON.parse(f.data), at: performance.now() });
      }
    }
  })().catch(() => undefined);
  return { events, close: () => { ctrl.abort(); return done; }, wait: (p, ms) => until(() => events.find(p), ms) };
}

const near = { lat: 12.905 + Math.random() * 0.02, lng: 77.56 + Math.random() * 0.02 };
const actors = (await call(A, 'POST', '/api/eval/actors', { b: { riders: 6, restaurants: 1, customers: 2, near, rider_capacity: 2 } })).body;
const [cust, other] = actors.customers, [rest] = actors.restaurants;
const rider = new Map(actors.riders.map((r) => [r.id, r]));
const order = async (base = A) => (await call(base, 'POST', '/api/orders', { t: cust.token, h: { 'idempotency-key': randomUUID() }, b: { restaurant_id: rest.id } })).body;

// 1. The balancer really uses both.
if (!process.env.API_NODES) {
  const by = new Set();
  for (let i = 0; i < 10; i++) by.add((await call(LB, 'GET', '/health/live')).by);
  check('balancer spreads requests over both instances', by.size === 2, [...by].join(', '));
}

// 2. One idempotency key, 100 parallel requests, half to each instance.
const key = randomUUID();
const same = await Promise.all(Array.from({ length: 100 }, (_, i) => call(i % 2 ? A : B, 'POST', '/api/orders', { t: cust.token, h: { 'idempotency-key': key }, b: { restaurant_id: rest.id } })));
check('100 parallel creates with one key on two instances make one order', new Set(same.map((r) => r.body?.id)).size === 1 && same.every((r) => r.s === 200 || r.s === 201), `statuses ${[...new Set(same.map((r) => r.s))]}`);

// 3. The same webhook delivered 20 times, half to each.
const o = same[0].body;
const ev = sign({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
const hooks = await Promise.all(Array.from({ length: 20 }, (_, i) => call(i % 2 ? A : B, 'POST', '/api/payments/webhook', ev)));
check('a webhook sent to both instances is applied once', hooks.filter((r) => r.s === 200).length === 1 && hooks.filter((r) => r.s === 409).length === 19);

// 4. Tracking on A while every write goes to B (and the reverse for a second order).
async function journey(o, watchOn, writeTo, label) {
  const s = stream(watchOn, `/api/orders/${o.id}/track`, cust.token);
  await s.wait((e) => e.event === 'snapshot');
  const lag = [];
  const move = async (token, status) => {
    const r = await call(writeTo, 'POST', `/api/orders/${o.id}/status`, { t: token, b: { status } });
    const t = performance.now();
    const seen = await s.wait((e) => e.event !== 'snapshot' && e.data?.status === status);
    if (r.s !== 200 || !seen) throw new Error(`${label}: ${status} -> ${r.s}, seen=${!!seen}`);
    lag.push(Math.max(0, seen.at - t));
  };
  await move(rest.token, 'ACCEPTED');
  await move(rest.token, 'READY');
  const offer = await until(async () => { for (const r of rider.values()) { const x = (await call(writeTo, 'GET', `/api/riders/${r.id}/offers`, { t: r.token })).body?.offers?.find((y) => y.order_id === o.id); if (x) return { ...x, r }; } });
  // 5. The same offer accepted 10 times on each instance at once.
  const acc = await Promise.all(Array.from({ length: 20 }, (_, i) => call(i % 2 ? A : B, 'POST', `/api/riders/${offer.r.id}/offers/${offer.offer_id}/accept`, { t: offer.r.token })));
  await s.wait((e) => e.event === 'rider_assigned');
  const me = (await call(watchOn, 'GET', `/api/riders/${offer.r.id}`, { t: offer.r.token })).body;
  check(`${label}: 20 parallel accepts on two instances make one assignment`, acc.every((r) => r.s === 200 || r.s === 409) && acc.some((r) => r.s === 200) && me.load === me.active_orders.length && me.active_orders.filter((x) => x.id === o.id).length === 1, `load ${me.load}, active orders ${me.active_orders.length}`);
  const before = s.events.length;
  await call(writeTo, 'POST', `/api/riders/${offer.r.id}/location`, { t: offer.r.token, b: { lat: near.lat, lng: near.lng } });
  const loc = await until(() => s.events.slice(before).find((e) => e.event === 'rider_location'));
  await move(offer.r.token, 'PICKED_UP');
  // Drop the stream, miss an event, resume on the OTHER instance.
  const lastId = [...s.events].reverse().find((e) => e.id)?.id;
  await s.close();
  await call(watchOn, 'POST', `/api/orders/${o.id}/status`, { t: offer.r.token, b: { status: 'DELIVERED' } });
  await sleep(500);
  const s2 = stream(writeTo, `/api/orders/${o.id}/track`, cust.token, lastId);
  const missed = await s2.wait((e) => e.event !== 'snapshot' && e.data?.status === 'DELIVERED');
  await s2.close();
  const order = s.events.filter((e) => e.event !== 'snapshot' && e.data?.status).map((e) => e.data.status).filter((x, i, l) => x !== l[i - 1]);
  check(`${label}: status events arrive in order across instances`, order.join() === 'ACCEPTED,READY,PICKED_UP', `${order.join(' > ')}; slowest ${Math.round(Math.max(...lag))} ms after the write`);
  check(`${label}: rider location crosses instances`, !!loc);
  check(`${label}: resuming on the other instance replays the missed event`, !!missed);
}
const o2 = await order(B);
const ev2 = sign({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o2.id, amount: o2.total } });
await call(B, 'POST', '/api/payments/webhook', ev2);
for (const [i, args] of [[o, A, B, 'watch A, write B'], [o2, B, A, 'watch B, write A']].entries()) await journey(...args).catch((e) => check(`journey ${i + 1}`, false, e.message));

// 6. Limits and sessions are shared.
const asks = await Promise.all(Array.from({ length: 30 }, (_, i) => call(i % 2 ? A : B, 'POST', '/api/support/ask', { t: other.token, b: { question: 'where is my order?' } })));
const allowed = asks.filter((r) => r.s !== 429).length;
check('rate limit is shared: 30 requests over two instances, 20 allowed', allowed === 20, `allowed ${allowed}`);
const login = (await call(A, 'POST', '/api/auth/login', { b: { email: 'asha@demo.tomato.live', password: 'Tomato@123', include_refresh_token: true } })).body;
const renewed = await call(B, 'POST', '/api/auth/refresh', { b: { refresh_token: login.refresh_token } });
await call(A, 'POST', '/api/auth/logout', { b: { refresh_token: renewed.body.refresh_token } });
check('a session started on A renews on B, and a logout on A ends it on B', renewed.s === 200 && (await call(B, 'POST', '/api/auth/refresh', { b: { refresh_token: renewed.body.refresh_token } })).s === 401);

const admin = (await call(LB, 'POST', '/api/auth/login', { b: { email: 'admin@demo.tomato.live', password: process.env.ADMIN_PASSWORD ?? 'Tomato@123' } })).body.access_token;
const sys = (await call(LB, 'GET', '/api/ops/system', { t: admin })).body;
check('system page lists every instance', sys.worker.instances.length === 2 && sys.api_process.instances.length === 2, `${sys.worker.instances.length} workers, ${sys.api_process.instances.length} APIs`);
const inv = (await call(LB, 'GET', '/api/ops/invariants', { t: admin })).body;
check('all invariants are zero', inv.results.every((x) => x.violations === 0));
for (const r of rider.values()) await call(LB, 'POST', `/api/riders/${r.id}/availability`, { t: r.token, b: { online: false } });
process.exit(failed ? 1 : 0);
