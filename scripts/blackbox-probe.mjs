// Usage: node scripts/blackbox-probe.mjs   (API_URL defaults to http://localhost:4100; needs ENABLE_EVAL_ENDPOINTS=true)
// Black-box probe written from the brief only.
import { createHmac, randomUUID } from 'node:crypto';
const API = process.env.API_URL ?? 'http://localhost:4100';
const j = async (m, p, { t, b, h = {} } = {}) => { const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}), ...h }, body: b === undefined ? undefined : (typeof b === 'string' ? b : JSON.stringify(b)) }); let body; try { body = await r.json(); } catch { body = null; } return { s: r.status, body }; };
const out = [];
const check = (name, ok, extra = '') => out.push(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`);
const a = (await j('POST', '/api/eval/actors', { b: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 } })).body;
const [c] = a.customers, [r] = a.restaurants, [rd] = a.riders;
check('actors shape', a.riders[0].capacity === 2 && a.riders[0].token && r.token && c.token);
// 1. extra unknown fields on create
const o1 = await j('POST', '/api/orders', { t: c.token, h: { 'Idempotency-Key': randomUUID() }, b: { restaurant_id: r.id, customer_id: c.id, total: 999, amount: 999, currency: 'INR', foo: { bar: 1 } } });
check('create with unknown fields', o1.s === 201 && typeof o1.body.total === 'number', `${o1.s} total=${o1.body?.total}`);
// 2. items with id/qty shape
const o2 = await j('POST', '/api/orders', { t: c.token, h: { 'Idempotency-Key': randomUUID() }, b: { restaurant_id: r.id, items: [{ name: 'Thali', price: 25000, quantity: 1 }] } });
check('create with ad-hoc item', o2.s === 201, `${o2.s} ${o2.body?.error?.code ?? ''}`);
// 3. idempotency conflict code
const key = randomUUID();
await j('POST', '/api/orders', { t: c.token, h: { 'Idempotency-Key': key }, b: { restaurant_id: r.id } });
const dup = await j('POST', '/api/orders', { t: c.token, h: { 'Idempotency-Key': key }, b: { restaurant_id: r.id, notes: 'different' } });
check('same key different payload -> conflict', dup.s === 409 || dup.s === 422, `${dup.s} ${dup.body?.error?.code}`);
// 4. pay, then lowercase status + extra fields
const pay = async (o) => { const body = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } }); const t = Math.floor(Date.now() / 1000); const sig = createHmac('sha256', 'whsec_aiopen_r2_test').update(`${t}.${body}`).digest('hex'); return j('POST', '/api/payments/webhook', { b: body, h: { 'X-Signature': `t=${t},v1=${sig}` } }); };
check('webhook ok', (await pay(o1.body)).s === 200);
const st = await j('POST', `/api/orders/${o1.body.id}/status`, { t: r.token, b: { status: 'accepted', note: 'x', actor: 'restaurant' } });
check('lowercase status + extra fields', st.s === 200 && st.body.status === 'ACCEPTED', `${st.s} ${st.body?.error?.code ?? st.body?.status}`);
// 5. location aliases + extras
const l1 = await j('POST', `/api/riders/${rd.id}/location`, { t: rd.token, b: { lat: 12.97, lon: 77.59, timestamp: Date.now(), battery: 80 } });
check('location lat/lon + extra fields', l1.s >= 200 && l1.s < 300, `${l1.s} ${l1.body?.error?.code ?? ''}`);
const l2 = await j('POST', `/api/riders/${rd.id}/location`, { t: rd.token, b: { latitude: 12.97, longitude: 77.59 } });
check('location latitude/longitude', l2.s >= 200 && l2.s < 300, `${l2.s}`);
// 6. offers shape
const of = await j('GET', `/api/riders/${rd.id}/offers`, { t: rd.token });
check('offers shape', of.s === 200 && Array.isArray(of.body.offers), `${of.s}`);
// 7. burst: 300 orders from ONE customer as fast as allowed (harsher than 300/120s)
let n429 = 0, nOk = 0, other = 0;
const t0 = Date.now();
for (let b = 0; b < 30; b++) {
  const rs = await Promise.all(Array.from({ length: 10 }, () => j('POST', '/api/orders', { t: c.token, h: { 'Idempotency-Key': randomUUID() }, b: { restaurant_id: r.id } })));
  for (const x of rs) x.s === 201 ? nOk++ : x.s === 429 ? n429++ : other++;
}
check('300 orders from one customer, no 429', n429 === 0 && nOk === 300, `ok=${nOk} 429=${n429} other=${other} in ${Date.now() - t0} ms`);
// cleanup: cancel everything we made, riders offline
let cancelled = 0;
for (const st of ['PLACED', 'ACCEPTED']) {
  for (;;) {
    const list = (await j('GET', `/api/orders?status=${st}&limit=200`, { t: r.token })).body.orders ?? [];
    if (!list.length) break;
    for (const o of list) if ((await j('POST', `/api/orders/${o.id}/status`, { t: r.token, b: { status: 'CANCELLED', reason: 'probe cleanup' } })).s === 200) cancelled++;
  }
}
for (const x of a.riders) await j('POST', `/api/riders/${x.id}/availability`, { t: x.token, b: { online: false } });
console.log(out.join('\n'));
if (out.some((l) => l.startsWith('FAIL'))) process.exitCode = 1; console.log('cleanup cancelled', cancelled);
