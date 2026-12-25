import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { locationPool, pool, withTx } from '../../src/db/pool';
import { createRedis } from '../../src/lib/redis';
import { emit, OUTBOX_WAKE } from '../../src/lib/outbox';
import { drainOutbox, listenOutbox } from '../../src/worker/relay';
import { actors, api, getApp, uniqueCenter } from './../helpers';
import { config } from '../../src/config';

const held: Array<{ release: () => void }> = [];
async function holdAll(p: typeof pool) { for (let i = 0; i < p.options.max!; i++) held.push(await p.connect()); }
afterEach(() => { held.splice(0).forEach((c) => c.release()); });

const ping = (r: { id: string; token: string }, body: object) => api('POST', `/api/riders/${r.id}/location`, { token: r.token, body });

describe('location group commit', () => {
  it('writes 200 concurrent pings from 100 riders, each rider ending at its newest fix', async () => {
    const c = uniqueCenter();
    const a = await actors({ riders: 100, near: c });
    const t = Date.now();
    const res = await Promise.all(a.riders.flatMap((r, i) => [
      ping(r, { lat: c.lat, lng: c.lng + i * 1e-4, recorded_at: t }),
      ping(r, { lat: c.lat + 0.01, lng: c.lng + i * 1e-4, recorded_at: t + 1000 }),
    ]));
    expect(res.every((r) => r.status === 202)).toBe(true);
    // Requests race, so an older fix may arrive second and is then correctly not applied. The newest always is.
    expect(res.filter((_, i) => i % 2 === 1).every((r) => r.body.applied)).toBe(true);
    const rows = (await pool.query(`select rider_id, ST_Y(location::geometry) lat, ST_X(location::geometry) lng from rider_locations where rider_id = any($1::uuid[])`, [a.riders.map((r) => r.id)])).rows;
    const by = new Map(rows.map((x) => [x.rider_id, x]));
    a.riders.forEach((r, i) => {
      expect(by.get(r.id).lat).toBeCloseTo(c.lat + 0.01, 6);
      expect(by.get(r.id).lng).toBeCloseTo(c.lng + i * 1e-4, 6); // nobody got someone else's position
    });
  });

  it('keeps out-of-order and came-online semantics', async () => {
    const c = uniqueCenter();
    const { riders: [r] } = await actors({ riders: 1, near: c });
    await pool.query(`update rider_locations set last_seen = now() - interval '5 minutes', recorded_at = now() - interval '5 minutes' where rider_id=$1`, [r!.id]);
    const t = Date.now();
    expect((await ping(r!, { ...c, recorded_at: t })).body).toMatchObject({ applied: true, came_online: true });
    const old = await ping(r!, { lat: c.lat + 1, lng: c.lng, recorded_at: t - 60_000 });
    expect(old.body).toMatchObject({ applied: false, came_online: false });
    const row = (await pool.query(`select ST_Y(location::geometry) lat, last_seen > now() - interval '5 seconds' fresh from rider_locations where rider_id=$1`, [r!.id])).rows[0];
    expect(row.lat).toBeCloseTo(c.lat, 6);
    expect(row.fresh).toBe(true);
  });

  it('a deleted rider in the batch gets 404 and does not fail the others', async () => {
    const c = uniqueCenter();
    const { riders: [gone, ok] } = await actors({ riders: 2, near: c });
    await pool.query(`delete from users where id=$1`, [gone!.id]);
    const [a, b] = await Promise.all([ping(gone!, c), ping(ok!, c)]);
    expect(a.status).toBe(404);
    expect(b.status).toBe(202);
  });
});

describe('saturation', () => {
  it('pings still succeed when the main pool is exhausted, and vice versa', async () => {
    const c = uniqueCenter();
    const a = await actors({ riders: 1, near: c });
    await holdAll(pool);
    expect((await ping(a.riders[0]!, c)).status).toBe(202);
    held.splice(0).forEach((x) => x.release());
    await holdAll(locationPool);
    expect((await api('GET', `/api/riders/${a.riders[0]!.id}/offers`, { token: a.riders[0]!.token })).status).toBe(200);
  });

  it('answers 503 with Retry-After in the standard error shape instead of 500', async () => {
    const c = uniqueCenter();
    const a = await actors({ riders: 1, near: c });
    await holdAll(locationPool);
    const r = await ping(a.riders[0]!, c);
    expect(r.status).toBe(503);
    expect(r.body.error).toMatchObject({ code: 'OVERLOADED', details: { retry_after_seconds: 2 } });
    expect(r.body.error.request_id).toBeTruthy();
    expect(r.headers['retry-after']).toBe('2');
  });

  it('sheds reads first: accepts and other writes keep queueing for a connection', async () => {
    const a = await actors({ riders: 1 });
    await holdAll(pool);
    const waiting = Array.from({ length: config.SHED_READS_AT_WAITING }, () => pool.query('select 1'));
    expect((await api('GET', `/api/riders/${a.riders[0]!.id}/offers`, { token: a.riders[0]!.token })).status).toBe(503);
    const write = api('POST', `/api/riders/${a.riders[0]!.id}/offers/00000000-0000-4000-8000-000000000000/accept`, { token: a.riders[0]!.token });
    await new Promise((r) => setTimeout(r, 200));
    held.splice(0).forEach((x) => x.release());
    expect((await write).status).toBe(404); // it waited, ran, and found no such offer
    await Promise.all(waiting);
  });

  it('a short burst is not overload: reads wait for it to pass instead of failing', async () => {
    const a = await actors({ riders: 100, near: uniqueCenter() });
    const app = await getApp();
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const poll = (i: number) => fetch(`${base}/api/riders/${a.riders[i]!.id}/offers`, { headers: { authorization: `Bearer ${a.riders[i]!.token}` } }).then((r) => r.status);
    expect(await poll(0)).toBe(200); // the test above ended an overload; a read that finds no queue ends it here too
    await holdAll(pool);
    const waiting = Array.from({ length: config.SHED_READS_AT_WAITING }, () => pool.query('select 1'));
    const polls = a.riders.map((_, i) => poll(i)); // every rider in one instant
    setTimeout(() => held.splice(0).forEach((x) => x.release()), 100);
    expect(new Set(await Promise.all(polls))).toEqual(new Set([200]));
    await Promise.all(waiting);
  });
});

describe('single active relay', () => {
  it('does nothing while another worker holds the relay lock, then catches up', async () => {
    await drainOutbox();
    const id = (await pool.query(`insert into outbox(topic, payload) values ('test.event', $1) returning id`, [JSON.stringify({ type: 'test.event', at: new Date().toISOString() })])).rows[0].id;
    const published = async () => !!(await pool.query(`select published_at from outbox where id=$1`, [id])).rows[0].published_at;
    const other = await pool.connect();
    try {
      await other.query('begin');
      await other.query('select pg_advisory_xact_lock(727275)');
      await drainOutbox();
      expect(await published()).toBe(false);
      await other.query('rollback'); // the other worker died: its lock is gone
    } finally { other.release(); }
    await drainOutbox();
    expect(await published()).toBe(true);
  });
});


describe('relay wake-up', () => {
  it('a committed event wakes the relay without polling; a rolled-back one does not', async () => {
    const sub = createRedis('test-wake');
    let wakes = 0;
    sub.on('message', () => wakes++);
    await sub.subscribe(OUTBOX_WAKE);
    const unlisten = await listenOutbox();
    const type = `test.${randomUUID()}`;
    await withTx(async (tx) => { await emit(tx, { type }); throw new Error('rollback'); }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect(wakes).toBe(0);
    await withTx((tx) => emit(tx, { type }));
    const published = async () => (await pool.query(`select published_at from outbox where topic=$1`, [type])).rows;
    const end = Date.now() + 2000;
    while (!(await published())[0]?.published_at && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    const rows = await published();
    expect(rows).toHaveLength(1);
    expect(rows[0].published_at).toBeTruthy(); // nothing polls in this test: the wake-up did it
    expect(wakes).toBe(1);
    unlisten(); sub.disconnect();
  });
});
