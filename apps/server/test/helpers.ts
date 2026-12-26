import { createHmac, randomUUID } from 'node:crypto';

import { buildApp } from '../src/api/app';
import { pool } from '../src/db/pool';
import { dispatchQueue } from '../src/lib/queues';
import { redis } from '../src/lib/redis';
import { dispatchOrder } from '../src/modules/dispatch/engine';

let app: Awaited<ReturnType<typeof buildApp>> | undefined;
export async function getApp() {
  if (!app) { app = await buildApp(); await app.ready(); }
  return app;
}

export type Res = { status: number; body: any; headers: Record<string, any> };
export async function api(method: string, url: string, o: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; remoteAddress?: string } = {}): Promise<Res> {
  const a = await getApp();
  const payload = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  const r = await a.inject({
    method: method as any, url,
    headers: { ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
    payload,
    ...(o.remoteAddress ? { remoteAddress: o.remoteAddress } : {}),
  });
  let body: any = r.body;
  try { body = JSON.parse(r.body); } catch { /* text */ }
  return { status: r.statusCode, body, headers: r.headers as any };
}

export const near = { lat: 12.9716, lng: 77.5946 };

const testIp = `10.${process.pid % 250}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
export async function actors(o: { riders?: number; restaurants?: number; customers?: number; capacity?: number; radius_m?: number; near?: { lat: number; lng: number } } = {}) {
  // One address per test process, so a long suite is not limited as if it were a single client.
  const r = await api('POST', '/api/eval/actors', { remoteAddress: testIp, body: { riders: o.riders ?? 0, restaurants: o.restaurants ?? 1, customers: o.customers ?? 1, near: o.near ?? near, rider_capacity: o.capacity ?? 2, radius_m: o.radius_m ?? 1500 } });
  if (r.status !== 201) throw new Error(`actors: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { riders: Array<{ id: string; token: string; capacity: number }>; restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };
}

export const SECRET = 'whsec_aiopen_r2_test';
export function signed(body: object | string, o: { t?: number; secret?: string } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const t = o.t ?? Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', o.secret ?? SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, header: `t=${t},v1=${mac}` };
}

export async function pay(orderId: string, amount: number, eventId = `evt_${randomUUID()}`) {
  const s = signed({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return api('POST', '/api/payments/webhook', { raw: s.raw, headers: { 'x-signature': s.header } });
}

export async function placeOrder(customerToken: string, restaurantId: string, extra: Record<string, unknown> = {}) {
  const r = await api('POST', '/api/orders', { token: customerToken, body: { restaurant_id: restaurantId, ...extra }, headers: { 'idempotency-key': randomUUID() } });
  if (r.status !== 201) throw new Error(`order: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

/** Customer places + pays, restaurant accepts + marks READY. Returns the order. */
export async function readyOrder(customer: { token: string }, restaurant: { id: string; token: string }, extra: Record<string, unknown> = {}) {
  const o = await placeOrder(customer.token, restaurant.id, extra);
  expectStatus(await pay(o.id, o.total), 200);
  expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } }), 200);
  expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: restaurant.token, body: { status: 'READY' } }), 200);
  return o;
}

export function expectStatus(r: Res, status: number) {
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r;
}

/** Run dispatch directly (what the worker does) and return the result. */
export const dispatch = (orderId: string) => dispatchOrder(orderId, 'test');

/** The job queued for this order (`dispatch-<id>`) or rider (`kick-<id>`), if there is one. */
export async function queuedJob(key: string) {
  const id = await dispatchQueue().getDeduplicationJobId(key);
  return id ? dispatchQueue().getJob(id) : undefined;
}

export async function riderLoad(riderId: string) {
  return (await pool.query(`select load from riders where id=$1`, [riderId])).rows[0].load as number;
}

/** Make a pending offer look old enough to have expired (respecting the created<expires check). */
export async function backdateOffer(offerId: string, secondsAgo = 1) {
  await pool.query(`update dispatch_offers set created_at = clock_timestamp() - make_interval(secs => $2 + 31), expires_at = clock_timestamp() - make_interval(secs => $2) where id=$1`, [offerId, secondsAgo]);
}

export async function invariantsOk() {
  const { runInvariants } = await import('../src/modules/ops/invariants');
  const r = await runInvariants();
  const bad = r.results.filter((x) => x.violations > 0);
  if (bad.length) throw new Error(`invariant violations: ${JSON.stringify(bad)}`);
  return true;
}

/** Isolate riders: take every other rider offline so tests control who is eligible. */
export async function onlyTheseRidersOnline(ids: string[]) {
  await pool.query(`update riders set status='OFFLINE' where not (id = any($1::uuid[]))`, [ids]);
  await pool.query(`update riders set status='ONLINE' where id = any($1::uuid[])`, [ids]);
}

/** Each test gets its own neighbourhood (~25 km apart) so riders from other tests are never candidates. */
// Every test gets its own area so riders from other tests are never dispatch candidates.
// Test files run in separate processes, so each process claims a block of 100 grid cells from
// a shared Redis counter (a per-process offset alone could put two files within the 5-9 km
// dispatch radius). Cells are 0.25 deg lat x 0.3 deg lng (~28 x 33 km); the grid wraps after
// 12,000 cells, long after any rider in it has gone stale (60 s).
const centerBlock = Number(await redis.incr('test:center-block'));
let centerSeq = 0;
export function uniqueCenter() {
  if (centerSeq >= 100) throw new Error('uniqueCenter: block exhausted; raise the block size');
  const cell = (centerBlock * 100 + centerSeq++) % 12_000;
  return { lat: 8 + (cell % 40) * 0.25, lng: 70 + Math.floor(cell / 40) * 0.3 };
}

export type StreamEvent = { id?: string; event: string; data: any };
/** Minimal SSE client over fetch (what the browser app uses too). */
export function openStream(base: string, path: string, token: string, headers: Record<string, string> = {}) {
  const events: StreamEvent[] = [];
  const ctrl = new AbortController();
  const ready = (async () => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', ...headers }, signal: ctrl.signal });
    return res;
  })();
  const pump = ready.then(async (res) => {
    if (!res.ok) return; // refused: the body is for the test to read
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev: StreamEvent = { event: 'message', data: null };
          for (const line of chunk.split('\n')) {
            if (line.startsWith('id: ')) ev.id = line.slice(4);
            else if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
          }
          if (ev.data !== null) events.push(ev);
        }
      }
    } catch { /* aborted */ }
  });
  const waitFor = async (pred: (e: StreamEvent) => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const e = events.find(pred); if (e) return e; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error(`timeout waiting for event; got ${events.map((e) => e.event).join(',')}`);
  };
  return { events, ready, waitFor, close: () => { ctrl.abort(); return pump.catch(() => undefined); } };
}
