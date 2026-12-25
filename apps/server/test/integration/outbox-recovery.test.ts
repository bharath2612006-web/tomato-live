import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/db/pool';
import { createRedis, redis } from '../../src/lib/redis';
import { CH, orderStreamKey } from '../../src/modules/tracking/live';
import { signToken } from '../../src/modules/auth/auth';
import * as relay from '../../src/worker/relay';
import { prune } from '../../src/worker/retention';
import { api, actors, expectStatus, getApp, placeOrder, uniqueCenter } from '../helpers';

const { drainOutbox } = relay;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Row = { id: number; attempts: number; replays: number; published_at: Date | null; failed_at: Date | null; next_attempt_at: Date | null; last_error: string | null };
const row = async (id: number) => (await pool.query(`select * from outbox where id=$1`, [id])).rows[0] as Row;
const add = async (orderId: string, type: string, data?: unknown) =>
  (await pool.query(`insert into outbox(topic, aggregate_id, payload) values ($1,$2,$3) returning id`, [type, orderId, JSON.stringify({ type, order_id: orderId, at: new Date().toISOString(), data })])).rows[0].id as number;
/** An offer event without its details cannot be handled, however often it is tried. */
const addBroken = (orderId: string) => add(orderId, 'offer.created');
const retryDue = (id: number) => pool.query(`update outbox set next_attempt_at = null where id=$1`, [id]);
const statusEvents = async (orderId: string) => (await redis.xrange(orderStreamKey(orderId), '-', '+')).map(([, f]) => Number(f[5]));
const admin = async () => {
  const id = (await pool.query(`insert into users(role, name, email) values ('ADMIN','Ops',$1) returning id`, [`ops-${randomUUID()}@test.local`])).rows[0].id;
  return { id, token: await signToken({ id, role: 'ADMIN' }) };
};
async function untilFailed(id: number) {
  for (let i = 0; i < 40 && !(await row(id)).failed_at; i++) { await retryDue(id); await drainOutbox(); }
  return row(id);
}

beforeEach(async () => { await drainOutbox(); });
afterEach(async () => { vi.restoreAllMocks(); await pool.query(`update outbox set published_at = now(), failed_at = null where published_at is null`); });

describe('an event that cannot be published', () => {
  it('is tried again later, not in a loop, and nothing of the same order overtakes it', async () => {
    const [mine, other] = [randomUUID(), randomUUID()];
    const broken = await addBroken(mine), later = await add(mine, 'order.status', { status: 'PICKED_UP' }), unrelated = await add(other, 'order.status', { status: 'READY' });
    await drainOutbox();
    expect((await row(unrelated)).published_at).toBeTruthy();
    const first = await row(broken);
    expect(first).toMatchObject({ attempts: 1, published_at: null, failed_at: null, last_error: expect.stringMatching(/\w/) });
    expect(first.next_attempt_at!.getTime()).toBeGreaterThan(Date.now());
    for (let i = 0; i < 5; i++) await drainOutbox();
    expect((await row(broken)).attempts).toBe(1);
    expect(await row(later)).toMatchObject({ published_at: null, attempts: 0 });
    expect(await statusEvents(mine)).not.toContain(later);
  });

  it('ends as failed, never as published, with its history, and still holds later events back', async () => {
    const order = randomUUID();
    const broken = await addBroken(order), later = await add(order, 'order.status', { status: 'PICKED_UP' });
    const waits: number[] = [];
    for (let i = 0; i < 40 && !(await row(broken)).failed_at; i++) {
      await retryDue(broken); await drainOutbox();
      const r = await row(broken);
      if (!r.failed_at) waits.push(r.next_attempt_at!.getTime() - Date.now());
    }
    expect(await row(broken)).toMatchObject({ attempts: 10, published_at: null, failed_at: expect.any(Date), last_error: expect.any(String) });
    expect(waits.at(-1)!).toBeGreaterThan(waits[0]!);
    expect(Math.max(...waits)).toBeLessThanOrEqual(60_000);
    await drainOutbox();
    expect(await row(broken)).toMatchObject({ attempts: 10 }); // no more tries by itself
    expect(await row(later)).toMatchObject({ published_at: null });
  });

  it('is shown to operations, and an administrator can send it again, in order', async () => {
    const order = randomUUID();
    const broken = await addBroken(order), later = await add(order, 'order.status', { status: 'PICKED_UP' });
    await untilFailed(broken);
    const boss = await admin();
    const sys = (await api('GET', '/api/ops/system', { token: boss.token })).body;
    expect(sys.outbox).toMatchObject({ failed: 1, held_back: 1 });
    expect((await (await getApp()).inject({ method: 'GET', url: '/metrics' })).body).toContain('tomato_outbox_events{state="failed"} 1');
    const list = (await api('GET', '/api/ops/outbox/failed', { token: boss.token })).body.events;
    expect(list).toEqual([expect.objectContaining({ id: broken, topic: 'offer.created', order_id: order, attempts: 10, last_error: expect.any(String), held_back: 1 })]);

    // The cause is still there: it fails again, and the count goes on.
    expectStatus(await api('POST', `/api/ops/outbox/${broken}/retry`, { token: boss.token }), 202);
    expect((await untilFailed(broken)).attempts).toBe(20);
    // The cause is fixed.
    await pool.query(`update outbox set payload = payload || $2 where id=$1`, [broken, JSON.stringify({ data: { offer_id: randomUUID(), expires_at: new Date().toISOString() } })]);
    expectStatus(await api('POST', `/api/ops/outbox/${broken}/retry`, { token: boss.token }), 202);
    await drainOutbox();
    expect(await row(broken)).toMatchObject({ published_at: expect.any(Date), failed_at: null, attempts: 20, replays: 2 });
    // Every attempt may have reached the stream (at least once); viewers drop repeats by their seq.
    expect([...new Set(await statusEvents(order))]).toEqual([broken, later]);
    const log = await pool.query(`select * from audit_logs where actor_id=$1 and action='outbox.retry' order by created_at`, [boss.id]);
    expect(log.rows).toHaveLength(2);
    expect(log.rows[0]).toMatchObject({ entity_id: String(broken), details: { attempts: 10, last_error: expect.any(String) } });
  });

  it('can be sent again only by an administrator, only if it failed, and only once per failure', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const broken = await addBroken(randomUUID());
    const retry = (token?: string, id: unknown = broken) => api('POST', `/api/ops/outbox/${id}/retry`, { token });
    const boss = await admin();
    expectStatus(await retry(boss.token), 409); // still being tried
    await untilFailed(broken);
    for (const t of [a.customers[0]!.token, a.restaurants[0]!.token, a.riders[0]!.token]) {
      expectStatus(await retry(t), 403);
      expectStatus(await api('GET', '/api/ops/outbox/failed', { token: t }), 403);
      expectStatus(await api('POST', '/api/ops/outbox/retry', { token: t }), 403);
    }
    expectStatus(await retry(), 401);
    expectStatus(await retry(boss.token, 999_999_999), 404);
    expectStatus(await retry(boss.token, 'abc'), 400);
    const both = await Promise.all([retry(boss.token), retry(boss.token)]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    await untilFailed(broken);
    expect((await api('POST', '/api/ops/outbox/retry', { token: boss.token })).body).toMatchObject({ retried: 1 });
  });

  it('is never cleaned up while it is unresolved', async () => {
    const order = randomUUID();
    const old = await add(order, 'order.status', { status: 'READY' });
    await drainOutbox();
    const broken = await addBroken(order), later = await add(order, 'order.status', { status: 'PICKED_UP' });
    await untilFailed(broken);
    await pool.query(`update outbox set created_at = now() - interval '30 days', failed_at = case when failed_at is not null then now() - interval '30 days' end, published_at = case when published_at is not null then now() - interval '30 days' end where aggregate_id=$1`, [order]);
    await prune();
    expect((await pool.query(`select id from outbox where aggregate_id=$1 order by id`, [order])).rows.map((r) => r.id)).toEqual([broken, later]);
    expect(await row(old)).toBeUndefined();
  });
});

describe('infrastructure failures', () => {
  it('Redis being away uses up no attempts; everything is published in order when it is back', async () => {
    const order = randomUUID();
    const ids = [await add(order, 'order.status', { status: 'ACCEPTED' }), await add(order, 'order.ready', { status: 'READY' }), await add(order, 'order.status', { status: 'PICKED_UP' })];
    redis.disconnect();
    try {
      for (let i = 0; i < 12; i++) { await drainOutbox(); await pause(100); }
      for (const id of ids) expect(await row(id)).toMatchObject({ attempts: 0, published_at: null, failed_at: null });
    } finally { await redis.connect(); }
    await vi.waitFor(async () => { await drainOutbox(); expect((await row(ids[2]!)).published_at).toBeTruthy(); }, { timeout: 5000, interval: 100 });
    expect(await statusEvents(order)).toEqual(ids);
  });

  it('Redis refusing writes (out of memory, read-only) is an outage too, not the event\'s fault', async () => {
    const id = await add(randomUUID(), 'order.status', { status: 'READY' });
    const spy = vi.spyOn(redis, 'xadd').mockRejectedValue(Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), { name: 'ReplyError' }));
    await drainOutbox();
    expect(await row(id)).toMatchObject({ attempts: 0, published_at: null });
    spy.mockRestore();
    await vi.waitFor(async () => { await drainOutbox(); expect((await row(id)).published_at).toBeTruthy(); }, { timeout: 5000, interval: 100 });
  });

  it('a relay that dies after publishing but before committing publishes again; the process survives', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    await drainOutbox();
    const id = await add(o.id, 'order.status', { status: 'ACCEPTED' });
    const got: number[] = [];
    const sub = createRedis('test-relay', { subscriber: true });
    await sub.subscribe(CH.order(o.id));
    sub.on('message', (_c, m) => { const w = JSON.parse(m); if (w.seq === id) got.push(id); });
    const publish = redis.publish.bind(redis);
    const spy = vi.spyOn(redis, 'publish').mockImplementation((async (ch: string, m: string) => {
      const n = await publish(ch, m);
      // Die on this event only: ETA and route updates of the order pass here too, at any moment.
      // The relay's connection is the one holding its lock; 5000 waits until it is gone, and the lock with it.
      if (ch === CH.order(o.id) && JSON.parse(m).seq === id) await pool.query(`select pg_terminate_backend(pid, 5000) from pg_locks where locktype='advisory' and objid=727275 and granted and database=(select oid from pg_database where datname=current_database())`);
      return n;
    }) as any);
    await drainOutbox();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect((await row(id)).published_at).toBeNull();
    await drainOutbox();
    expect((await row(id)).published_at).toBeTruthy();
    await vi.waitFor(() => expect(got).toEqual([id, id])); // at least once: consumers drop the second by its seq
    sub.disconnect();
  });

  it('several workers publish each event once and in order', async () => {
    const orders = Array.from({ length: 6 }, () => randomUUID());
    const ids = new Map<string, number[]>(orders.map((o) => [o, []]));
    for (let i = 0; i < 25; i++) for (const o of orders) ids.get(o)!.push(await add(o, 'order.status', { status: 'READY', i }));
    // Separate copies of the module, like separate processes: they share only the database and Redis.
    const copies: Array<typeof relay> = await Promise.all([1, 2, 3].map((n) => import(/* @vite-ignore */ `../../src/worker/relay?worker=${n}`)));
    expect(new Set([relay, ...copies].map((m) => m.drainOutbox)).size).toBe(4);
    const last = ids.get(orders[5]!)!.at(-1)!;
    await vi.waitFor(async () => { await Promise.all([relay, ...copies].map((m) => m.drainOutbox())); expect((await row(last)).published_at).toBeTruthy(); }, { timeout: 5000 });
    for (const o of orders) expect(await statusEvents(o)).toEqual(ids.get(o));
  });
});
