import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../../src/db/pool';
import { redis, createRedis } from '../../src/lib/redis';
import { CH } from '../../src/modules/tracking/live';
import { api, actors, dispatch, expectStatus, invariantsOk, queuedJob, readyOrder, uniqueCenter } from '../helpers';

afterEach(async () => { await invariantsOk(); });

type Rider = { id: string; token: string };
const ping = (r: Rider, body: object) => api('POST', `/api/riders/${r.id}/location`, { token: r.token, body });
const row = async (id: string) => (await pool.query(`select *, ST_Y(location::geometry) lat, ST_X(location::geometry) lng from rider_locations where rider_id=$1`, [id])).rows[0];
/** Let `s` seconds pass for one rider: every stored time moves back (a repeated device time must be moved back by the caller). */
const pass = (id: string, s: number) => pool.query(
  `update rider_locations set last_seen = last_seen - make_interval(secs => $2), position_at = position_at - make_interval(secs => $2),
     recorded_at = recorded_at - make_interval(secs => $2), device_time = device_time - make_interval(secs => $2) where rider_id=$1`, [id, s]);

async function one() {
  const near = uniqueCenter();
  const a = await actors({ riders: 1, near, radius_m: 300 });
  return { a, near, r: a.riders[0]!, order: () => readyOrder(a.customers[0]!, a.restaurants[0]!) };
}

describe('GPS freshness is not the same as being connected', () => {
  it('a phone that keeps repeating one old fix stays connected but gets no new orders', async () => {
    const { r, near, order } = await one();
    const t = Date.now();
    expect((await ping(r, { ...near, recorded_at: t })).body).toMatchObject({ applied: true, online: true, gps: 'fresh' });
    await pass(r.id, 61);
    for (let i = 0; i < 3; i++) {
      const again = await ping(r, { ...near, recorded_at: t - 61_000 });
      expect(again.status).toBe(202);
      expect(again.body).toMatchObject({ accepted: true, online: false, connected: true, availability: 'ONLINE', gps: 'stale', came_online: false });
    }
    const o = await order();
    expect((await dispatch(o.id)).result).toBe('no_rider');
    expect((await api('GET', `/api/riders/${r.id}`, { token: r.token })).body).toMatchObject({ online: false, connected: true, gps: 'stale', availability: 'ONLINE' });
    // A new fix brings them back at once.
    expect((await ping(r, near)).body).toMatchObject({ applied: true, online: true, gps: 'fresh', came_online: true });
    expect(await dispatch(o.id)).toMatchObject({ result: 'offered', rider_id: r.id });
  });

  it('older fixes show the rider is connected, but do not renew the position; an offer they hold can still be accepted', async () => {
    const { r, near, order } = await one();
    const t = Date.now();
    await ping(r, { ...near, recorded_at: t });
    const o = await order();
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    await pass(r.id, 61);
    expect((await ping(r, { lat: near.lat + 0.01, lng: near.lng, recorded_at: t - 70_000 })).body).toMatchObject({ applied: false, online: false, gps: 'stale' });
    expect((await row(r.id)).lat).toBeCloseTo(near.lat, 6);
    const acc = await api('POST', `/api/riders/${r.id}/offers/${d.offer_id}/accept`, { token: r.token });
    expect(acc.status).toBe(200);
  });

  it('manually offline: a ping never says online, and does not start a search', async () => {
    const { r, near } = await one();
    expectStatus(await api('POST', `/api/riders/${r.id}/availability`, { token: r.token, body: { online: false } }), 200);
    await pass(r.id, 120);
    await (await queuedJob(`kick-${r.id}`))?.remove();
    const p = await ping(r, near);
    expect(p.body).toMatchObject({ accepted: true, applied: true, online: false, connected: true, availability: 'OFFLINE', gps: 'fresh', came_online: false });
    expect(await queuedJob(`kick-${r.id}`)).toBeUndefined();
    // Switching themselves on does start one.
    expectStatus(await api('POST', `/api/riders/${r.id}/availability`, { token: r.token, body: { online: true } }), 200);
    await vi.waitFor(async () => expect((await queuedJob(`kick-${r.id}`))?.data).toEqual({ riderId: r.id }));
  });
});

describe('device clocks', () => {
  it('a clock stuck in the future cannot keep a parked rider online, a moving one stays online', async () => {
    const { r, near } = await one();
    const t = Date.now() + 3_600_000;
    expect((await ping(r, { ...near, recorded_at: t })).body).toMatchObject({ applied: true, online: true });
    await pass(r.id, 61);
    expect((await ping(r, { ...near, recorded_at: t - 61_000 })).body).toMatchObject({ online: false, gps: 'stale' });
    // The same broken clock, but the position changes: that is a new fix.
    expect((await ping(r, { lat: near.lat + 0.002, lng: near.lng, recorded_at: t - 61_000 })).body).toMatchObject({ applied: true, online: true, gps: 'fresh' });
  });

  it('a clock that is wrong but running works: ahead by an hour, or behind by ten minutes', async () => {
    for (const skew of [3_600_000, -600_000]) {
      const { r, near } = await one();
      const t = Date.now() + skew;
      const first = await ping(r, { lat: near.lat + 0.003, lng: near.lng, recorded_at: t });
      expect(first.body, `skew ${skew}`).toMatchObject({ applied: true, online: true }); // the first real fix replaces the seeded position
      await pass(r.id, 61);
      expect((await ping(r, { lat: near.lat + 0.003, lng: near.lng, recorded_at: t - 61_000 + 5_000 })).body, `skew ${skew}`).toMatchObject({ applied: true, online: true, gps: 'fresh' });
    }
  });

  it('two fixes from a clock ahead, arriving in the wrong order, leave the newer position', async () => {
    const { r, near } = await one();
    const t = Date.now() + 3_600_000;
    await ping(r, { lat: near.lat + 0.004, lng: near.lng, recorded_at: t + 5_000 });
    expect((await ping(r, { ...near, recorded_at: t })).body.applied).toBe(false);
    expect((await row(r.id)).lat).toBeCloseTo(near.lat + 0.004, 6);
  });

  it('a clock corrected from far ahead is believed again', async () => {
    const { r, near } = await one();
    await ping(r, { ...near, recorded_at: Date.now() + 3_600_000 });
    await pass(r.id, 6);
    expect((await ping(r, { lat: near.lat + 0.001, lng: near.lng, recorded_at: Date.now() })).body).toMatchObject({ applied: true, gps: 'fresh' });
  });

  it('accepts very old times and refuses impossible ones, without hurting pings in the same batch', async () => {
    const { r } = await one();
    const other = await one();
    expect((await ping(r, { lat: 12, lng: 77, recorded_at: 1 })).status).toBe(202);
    for (const recorded_at of [-8e15, -1, 9e15, 1e300, 'yesterday', '99999999999999999999', '']) {
      const [bad, good] = await Promise.all([ping(r, { lat: 12, lng: 77, recorded_at }), ping(other.r, other.near)]);
      expect([recorded_at, bad.status, bad.body.error?.code]).toEqual([recorded_at, 400, 'VALIDATION_ERROR']);
      expect(good.status).toBe(202);
    }
  });
});

describe('several API instances', () => {
  const tx = async (fn: (c: any) => Promise<void>) => { const c = await pool.connect(); try { await c.query('begin'); await fn(c); } finally { c.release(); } };

  it('answers what was really stored when another instance wrote a newer fix first', async () => {
    const { r, near } = await one();
    const t = Date.now();
    await ping(r, { ...near, recorded_at: t - 10_000 });
    let mine: any, theirs: Date;
    await tx(async (c) => {
      await c.query(`select 1 from rider_locations where rider_id=$1 for update`, [r.id]);
      const p = ping(r, { lat: near.lat + 0.01, lng: near.lng, recorded_at: t }); // waits for the other instance
      await new Promise((x) => setTimeout(x, 120));
      theirs = (await c.query(
        `update rider_locations set location = ST_SetSRID(ST_MakePoint($2,$3),4326)::geography, recorded_at=$4, device_time=$4, last_seen=clock_timestamp(), position_at=clock_timestamp() where rider_id=$1 returning last_seen`,
        [r.id, near.lng, near.lat + 0.02, new Date(t + 3_000)])).rows[0].last_seen;
      await c.query('commit');
      mine = await p;
    });
    expect(mine.body).toMatchObject({ accepted: true, applied: false });
    const now = await row(r.id);
    expect(now.lat).toBeCloseTo(near.lat + 0.02, 6);
    expect(now.last_seen.getTime()).toBeGreaterThanOrEqual(theirs!.getTime()); // liveness never goes backwards
    expect(new Date(mine.body.server_time).getTime()).toBeGreaterThanOrEqual(theirs!.getTime());
  });

  it('two writers racing: the newest fix wins, and only a fix that was newest is reported as applied', async () => {
    const a = await import('../../src/modules/riders/location-writer');
    vi.resetModules();
    const b = await import('../../src/modules/riders/location-writer'); // its own queue, as in another process
    expect(b.writeLocation).not.toBe(a.writeLocation);
    const { r, near } = await one();
    const t = Date.now();
    for (let round = 0; round < 10; round++) {
      const base = t + round * 100;
      const fix = (i: number) => ({ lat: near.lat + i * 1e-4, lng: near.lng, heading: null, speed: null, accuracy: null, recordedAt: base + i, deviceTime: base + i });
      const res = await Promise.all([a.writeLocation(r.id, fix(1)), b.writeLocation(r.id, fix(3)), a.writeLocation(r.id, fix(4)), b.writeLocation(r.id, fix(2))]);
      expect(res[2]!.applied).toBe(true);
      expect((await row(r.id)).lat).toBeCloseTo(near.lat + 4e-4, 7);
      const seqs = res.filter((x) => x.applied).map((x) => x.seq);
      expect(Math.max(...seqs)).toBe(res[2]!.seq);
    }
  });

  it('a fix that another instance has already overtaken is not published', async () => {
    const { publishLocations } = await import('../../src/modules/tracking/live');
    const { r, near } = await one();
    const sub = createRedis('test-loc', { subscriber: true });
    const seen: number[] = [];
    await sub.subscribe(CH.opsLoc);
    sub.on('message', (_c, m) => { const d = JSON.parse(m).data; if (d.rider_id === r.id) seen.push(d.seq); });
    const fix = (seq: number) => ({ lat: near.lat, lng: near.lng, heading: null, speed: null, recorded_at: new Date().toISOString(), server_time: new Date().toISOString(), seq });
    await publishLocations([[r.id, fix(200)]]);
    await publishLocations([[r.id, fix(100)]]);
    await publishLocations([[r.id, fix(300)]]);
    await vi.waitFor(() => expect(seen).toContain(300));
    expect(seen).toEqual([200, 300]);
    expect(JSON.parse((await redis.get(`loc:${r.id}`))!).seq).toBe(300);
    sub.disconnect();
  });
});
