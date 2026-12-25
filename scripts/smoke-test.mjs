/**
 * Checks a running deployment from the outside: the whole evaluation workflow, one order, about 20 seconds.
 *
 *   node scripts/smoke-test.mjs http://localhost:4100
 *   node scripts/smoke-test.mjs https://api.example.com --allow api.example.com
 *
 * It creates riders, a restaurant, a customer and orders, so it is only for evaluation environments with their own
 * database. It has no default address, a public host must be named again with --allow, and it stops before writing
 * anything if the server does not say that its evaluation endpoints are on.
 *
 * WEBHOOK_SECRET                          the deployment's secret (default: the one from the brief)
 * SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD to read the server's own invariant checks; without them that part is SKIPPED
 */
import { createHmac, randomUUID } from 'node:crypto';

const args = process.argv.slice(2).filter((a) => a !== '--');
const allowed = args.includes('--allow') ? args.splice(args.indexOf('--allow'), 2)[1] : undefined;
const usage = (m) => { console.error(`${m}\nusage: node scripts/smoke-test.mjs <API base URL> [--allow <host>]`); process.exit(2); };
if (!args[0] || !URL.canParse(args[0])) usage('Which deployment?');
const { origin: API, hostname } = new URL(args[0]);
if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) && allowed !== hostname) usage(`${hostname} is not on this computer. If it is your evaluation environment, add --allow ${hostname}`);
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, path, { token, body, headers = {} } = {}) => {
  const raw = body === undefined || typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(API + path, { method, body: raw, signal: AbortSignal.timeout(20_000), headers: { ...(raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  const text = await r.text();
  let data = text; try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: data };
};
const until = async (fn, ms = 15_000) => { for (const end = Date.now() + ms; ;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(200); } };
class Failed extends Error {}
const expect = (ok, why) => { if (!ok) throw new Failed(typeof why === 'string' ? why : JSON.stringify(why)?.slice(0, 300)); };
const count = { passed: 0, skipped: 0 };
let n = 0;
const step = async (name, fn) => {
  n++;
  try {
    const note = await fn();
    const skipped = note?.startsWith?.('SKIPPED');
    count[skipped ? 'skipped' : 'passed']++;
    console.log(`${skipped ? 'SKIP' : 'PASS'}  ${String(n).padStart(2)}. ${name}${note ? `: ${skipped ? note.slice(8) : note}` : ''}`);
  } catch (e) {
    console.log(`FAIL  ${String(n).padStart(2)}. ${name}: ${e.cause?.code ?? e.message}`);
    throw new Failed('stopped');
  }
};
const north = (p, metres) => ({ lat: p.lat + metres / 111_195, lng: p.lng });
const pay = (order, amount = order.total) => {
  const raw = JSON.stringify({ id: `evt_smoke_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount } });
  const t = Math.floor(Date.now() / 1000);
  return { body: raw, headers: { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` } };
};

/** Reads GET /api/orders/:id/track in the background. */
function track(id, token) {
  const events = [], stop = new AbortController();
  void (async () => {
    const r = await fetch(`${API}/api/orders/${id}/track`, { headers: { authorization: `Bearer ${token}` }, signal: stop.signal });
    let buf = '';
    for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const f = Object.fromEntries(buf.slice(0, i).split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
        if (f.data) events.push({ event: f.event, data: JSON.parse(f.data) });
      }
    }
  })().catch(() => undefined);
  return { events, stop: () => stop.abort(), wait: (event, test = () => true) => until(() => events.find((e) => e.event === event && test(e.data))) };
}

let actors, order, offer, near, nearest, stream;
const at = new Map(); // rider id -> position
const ping = async (r) => { const res = await call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: at.get(r.id) }); expect(res.status === 202, res.body); };
const setStatus = async (who, status, want = 200) => { const r = await call('POST', `/api/orders/${order.id}/status`, { token: who.token, body: { status } }); expect(r.status === want, `${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const started = Date.now();
try {
  await step('Health', async () => {
    const r = await call('GET', '/health');
    expect(r.status === 200 && r.body.status === 'ok', `${r.status} ${r.body?.status}: ${JSON.stringify(r.body?.components)?.slice(0, 200)}`);
    if (!r.body.features?.eval_endpoints) { console.error('ENABLE_EVAL_ENDPOINTS is off here, so this is not an evaluation environment. Nothing was written.'); process.exit(2); }
    return 'database, Redis and worker are up';
  });
  await step('Documentation at /docs', async () => {
    const [page, spec] = [await call('GET', '/docs'), await call('GET', '/docs/json')];
    expect(page.status === 200 && spec.status === 200, `${page.status}, ${spec.status}`);
    const missing = ['/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location', '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors'].filter((p) => !spec.body.paths[p]);
    expect(!missing.length, `not documented: ${missing}`);
  });
  await step('Create evaluation actors', async () => {
    // Somewhere random, so that riders of an earlier run or of somebody else are out of reach.
    near = { lat: 12.2 + Math.random() * 1.4, lng: 76.9 + Math.random() * 1.4 };
    const r = await call('POST', '/api/eval/actors', { body: { riders: 3, restaurants: 1, customers: 1, near, rider_capacity: 1 } });
    expect(r.status === 201 && r.body.riders.length === 3 && r.body.riders.every((x) => x.id && x.token && x.capacity === 1) && r.body.restaurants[0].token && r.body.customers[0].token, r.body);
    actors = { riders: r.body.riders, restaurant: r.body.restaurants[0], customer: r.body.customers[0] };
  });
  await step('Create an order with Idempotency-Key', async () => {
    actors.key = randomUUID();
    const r = await call('POST', '/api/orders', { token: actors.customer.token, headers: { 'idempotency-key': actors.key }, body: { restaurant_id: actors.restaurant.id } });
    expect(r.status === 201 && r.body.id && r.body.status === 'PLACED' && Number.isInteger(r.body.total), r.body);
    order = r.body;
    return `total ${order.total}`;
  });
  await step('Fresh rider locations', async () => {
    actors.riders.forEach((r, i) => at.set(r.id, north(order.pickup, [1500, 300, 900][i])));
    nearest = actors.riders[1];
    for (const r of actors.riders) await ping(r);
  });
  await step('Repeat the same request', async () => {
    const same = await Promise.all([1, 2, 3].map(() => call('POST', '/api/orders', { token: actors.customer.token, headers: { 'idempotency-key': actors.key }, body: { restaurant_id: actors.restaurant.id } })));
    expect(same.every((r) => r.status < 300 && r.body.id === order.id), same.map((r) => r.status));
    const other = await call('POST', '/api/orders', { token: actors.customer.token, headers: { 'idempotency-key': actors.key }, body: { restaurant_id: actors.restaurant.id, notes: 'something else' } });
    expect(other.status === 409, `same key, other content: ${other.status}`);
  });
  await step('Exactly one order exists', async () => {
    const r = await call('GET', '/api/orders', { token: actors.customer.token });
    expect(r.body.orders?.length === 1, r.body);
  });
  await step('The restaurant cannot accept before payment', async () => {
    expect((await setStatus(actors.restaurant, 'ACCEPTED', 409)).error.code === 'PAYMENT_REQUIRED', 'other error code');
  });
  await step('Signed payment webhook', async () => {
    const forged = pay(order); forged.headers['x-signature'] = forged.headers['x-signature'].replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    expect((await call('POST', '/api/payments/webhook', forged)).status === 401, 'a forged signature was accepted');
    const event = pay(order), r = await call('POST', '/api/payments/webhook', event);
    expect(r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
    expect((await call('POST', '/api/payments/webhook', event)).status === 409, 'the same event was accepted twice');
    return 'accepted once; forged and repeated ones refused';
  });
  await step('Payment recorded', async () => { const r = await call('GET', `/api/orders/${order.id}`, { token: actors.customer.token }); expect(r.body.payment_status === 'PAID', r.body); });
  stream = track(order.id, actors.customer.token);
  await step('The restaurant accepts', async () => { expect((await setStatus(actors.restaurant, 'ACCEPTED')).status === 'ACCEPTED', 'status'); });
  await step('Ready for pickup', async () => { for (const r of actors.riders) await ping(r); actors.readyAt = Date.now(); expect((await setStatus(actors.restaurant, 'READY')).status === 'READY', 'status'); });
  await step('Dispatched in the background, to the nearest rider', async () => {
    const lists = await until(async () => { const all = await Promise.all(actors.riders.map((r) => call('GET', `/api/riders/${r.id}/offers`, { token: r.token }))); return all.some((x) => x.body.offers?.length) && all; });
    expect(lists, 'no rider was offered the order within 15 s: is the worker running?');
    offer = lists[1].body.offers[0];
    expect(offer?.order_id === order.id && lists[0].body.offers.length + lists[2].body.offers.length === 0, 'the offer went to another rider');
    return `${((Date.now() - actors.readyAt) / 1000).toFixed(1)} s after READY`;
  });
  await step('The offer has offer_id and order_id', async () => { expect(offer.offer_id && offer.order_id === order.id, offer); });
  await step('The rider accepts, once', async () => {
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => call('POST', `/api/riders/${nearest.id}/offers/${offer.offer_id}/accept`, { token: nearest.token })));
    expect(all.filter((r) => r.status === 200 && !r.body.idempotent_replay).length === 1, all.map((r) => r.status));
    expect((await call('GET', `/api/riders/${nearest.id}`, { token: nearest.token })).body.load === 1, 'the slot is not taken');
  });
  await step('The customer sees it live (SSE)', async () => {
    expect(await stream.wait('snapshot'), 'no snapshot'); expect(await stream.wait('rider_assigned'), `events: ${stream.events.map((e) => e.event)}`);
  });
  await step('Rider positions arrive while the rider moves', async () => {
    for (const m of [200, 100, 0]) {
      const p = north(order.pickup, m); at.set(nearest.id, p); await ping(nearest);
      expect(await stream.wait('rider_location', (d) => Math.abs(d.lat - p.lat) < 1e-6), `position ${m} m from the restaurant did not arrive`);
    }
  });
  await step('The ETA follows', async () => {
    const etas = () => stream.events.filter((e) => e.event === 'eta_updated' && e.data.stage === 'TO_RESTAURANT').map((e) => e.data);
    expect(await until(() => etas().length > 1 && etas().at(-1).remaining_m < etas()[0].remaining_m), etas().map((e) => e.remaining_m));
    const [first, last] = [etas()[0], etas().at(-1)];
    expect(last.eta_minutes > 0, last);
    return `${first.remaining_m} m to go, then ${last.remaining_m} m; arrival in ${last.eta_minutes} min`;
  });
  const ask = async (question) => { const r = await call('POST', '/api/support/ask', { token: actors.customer.token, body: { question, order_id: order.id } }); expect(r.status === 200, r.body); return r.body; };
  await step('"Where is my order?"', async () => {
    const a = await ask('Where is my order?');
    expect(a.facts?.status === 'READY' && a.validation?.passed && a.tool_calls?.length && !/delivered|picked up your/i.test(a.answer), a);
    return `[${a.mode}] ${a.answer}`;
  });
  await step('"Why is it late?"', async () => { const a = await ask('Why is it late?'); expect(a.answer && a.validation?.passed, a); return `[${a.mode}] ${a.answer}`; });
  await step('Picked up', async () => { await setStatus(actors.riders[0], 'PICKED_UP', 404); /* another rider's order looks like none */ expect((await setStatus(nearest, 'PICKED_UP')).status === 'PICKED_UP', 'status'); });
  await step('Delivered', async () => { at.set(nearest.id, order.dropoff); await ping(nearest); expect((await setStatus(nearest, 'DELIVERED')).status === 'DELIVERED', 'status'); });
  await step('The rider is free again', async () => { const r = await call('GET', `/api/riders/${nearest.id}`, { token: nearest.token }); expect(r.body.load === 0, `load ${r.body.load}`); });
  await step('Tracking ends with the delivery', async () => {
    expect(await stream.wait('order_delivered'), `events: ${stream.events.map((e) => e.event)}`);
    const before = stream.events.length; await ping(nearest); await sleep(700);
    expect(!stream.events.slice(before).some((e) => e.event === 'rider_location'), 'the rider is still visible after the delivery');
    const final = track(order.id, actors.customer.token);
    const snap = await final.wait('snapshot'); final.stop();
    expect(JSON.stringify(snap?.data).includes('"DELIVERED"'), snap?.data);
  });
  await step('Assignment invariants', async () => {
    const tl = (await call('GET', `/api/orders/${order.id}/timeline`, { token: actors.restaurant.token })).body;
    expect(tl.dispatch.filter((d) => d.type === 'offer_accepted').length === 1, tl.dispatch);
    const { SMOKE_ADMIN_EMAIL: email, SMOKE_ADMIN_PASSWORD: password } = process.env;
    if (!email || !password) return 'SKIPPED this order has one assignment; the checks over all orders need SMOKE_ADMIN_EMAIL and SMOKE_ADMIN_PASSWORD';
    const login = await call('POST', '/api/auth/login', { body: { email, password } });
    expect(login.status === 200, `admin login: ${login.status}`);
    const inv = (await call('GET', '/api/ops/invariants', { token: login.body.access_token })).body;
    expect(inv.ok, inv);
    return `${inv.results.length} server checks, no violations`;
  });
} catch (e) {
  if (!(e instanceof Failed)) console.error(e);
  process.exitCode = 1;
} finally {
  stream?.stop();
  // Leave nothing in progress: an order nobody finishes would be offered to riders until it is cancelled.
  if (process.exitCode && order) await call('POST', `/api/orders/${order.id}/status`, { token: actors.restaurant.token, body: { status: 'CANCELLED', reason: 'smoke test failed' } }).catch(() => undefined);
  for (const r of actors?.riders ?? []) await call('POST', `/api/riders/${r.id}/availability`, { token: r.token, body: { online: false } }).catch(() => undefined);
}
console.log(`\n${process.exitCode ? 'FAILED' : 'OK'}: ${count.passed} passed, ${count.skipped} skipped${process.exitCode ? `, stopped at step ${n}` : ''}, ${((Date.now() - started) / 1000).toFixed(0)} s, ${API}`);
