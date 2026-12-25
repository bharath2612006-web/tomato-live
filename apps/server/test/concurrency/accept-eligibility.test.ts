import { afterEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { config } from '../../src/config';
import { dispatchOrder, expireOffer, expireOverdueOffers, releaseSilentRiders } from '../../src/modules/dispatch/engine';
import { dispatchQueue } from '../../src/lib/queues';
import { drainOutbox } from '../../src/worker/relay';
import { api, actors, dispatch, expectStatus, invariantsOk, readyOrder, riderLoad, uniqueCenter } from '../helpers';

afterEach(async () => { await invariantsOk(); });

type Rider = { id: string; token: string };
const accept = (r: Rider, offerId: string) => api('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });
const available = (r: Rider, online: boolean) => api('POST', `/api/riders/${r.id}/availability`, { token: r.token, body: { online } });
const silentFor = (id: string, s: number) => pool.query(`update rider_locations set last_seen = clock_timestamp() - make_interval(secs => $2) where rider_id=$1`, [id, s]);
const offerStatus = async (id: string) => (await pool.query(`select status from dispatch_offers where id=$1`, [id])).rows[0].status;
const orderRow = async (id: string) => (await pool.query(`select status, rider_id, next_dispatch_at <= clock_timestamp() due from orders where id=$1`, [id])).rows[0];

async function offered(riders = 1) {
  const a = await actors({ riders, near: uniqueCenter() });
  const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
  const d = await dispatch(o.id);
  if (d.result !== 'offered') throw new Error('no offer');
  return { a, o, offerId: d.offer_id, rd: a.riders.find((r) => r.id === d.rider_id)! };
}

/** The refused offer is closed, its slot is free, and the order is looking for another rider: all committed. */
async function expectReleased(x: Awaited<ReturnType<typeof offered>>) {
  expect(await offerStatus(x.offerId)).toBe('CANCELLED');
  expect(await riderLoad(x.rd.id)).toBe(0);
  expect(await orderRow(x.o.id)).toMatchObject({ status: 'READY', rider_id: null, due: true });
  expect((await pool.query(`select count(*) n from rider_assignments where order_id=$1`, [x.o.id])).rows[0].n).toBe(0);
}

describe('accepting needs a rider who is switched on', () => {
  it('refuses a rider who went offline by hand after the offer, frees the slot and searches again', async () => {
    const x = await offered(2);
    expectStatus(await available(x.rd, false), 200);
    const r = await accept(x.rd, x.offerId);
    expect([r.status, r.body.error?.code]).toEqual([409, 'RIDER_NOT_AVAILABLE']);
    expect(r.body.error.details).toMatchObject({ offer_id: x.offerId, reason: 'offline' });
    await expectReleased(x);
    const ev = (await pool.query(`select type, details from dispatch_events where offer_id=$1 order by id`, [x.offerId])).rows.at(-1);
    expect(ev).toMatchObject({ type: 'offer_cancelled', details: { by: 'accept', reason: 'offline' } });
    // Another rider gets it, and a repeated accept stays refused without touching anything again.
    const next = await dispatch(x.o.id);
    expect(next).toMatchObject({ result: 'offered' });
    expect(next.result === 'offered' && next.rider_id).not.toBe(x.rd.id);
    const again = await accept(x.rd, x.offerId);
    expect([again.status, again.body.error.code]).toEqual([409, 'OFFER_NOT_AVAILABLE']);
    expect(await riderLoad(x.rd.id)).toBe(0);
  });

  it('accepts within the 30 s even if the last location is over 60 s old by then: accepting is contact', async () => {
    const x = await offered();
    // The oldest it can be: offered just before 60 s of silence, answered just before the offer ends.
    await silentFor(x.rd.id, config.RIDER_OFFLINE_AFTER_SECONDS + config.OFFER_TTL_SECONDS - 1);
    expect((await accept(x.rd, x.offerId)).status).toBe(200);
    expect(await riderLoad(x.rd.id)).toBe(1);
    expect(await orderRow(x.o.id)).toMatchObject({ status: 'READY', rider_id: x.rd.id });
    // The time to pick up starts with the accept, so the order isn't taken back at once.
    expect(await releaseSilentRiders()).not.toContain(x.o.id);
  });

  it('a silent rider still gets no new offers', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    await silentFor(a.riders[0]!.id, config.RIDER_OFFLINE_AFTER_SECONDS + 1);
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    expect((await dispatch(o.id)).result).toBe('no_rider');
  });

  it('queues the order for dispatch again through the outbox, not in the request', async () => {
    const x = await offered();
    await drainOutbox();
    const job = async () => dispatchQueue().getJob(`dispatch-${x.o.id}`);
    await (await job())?.remove(); // left by order.ready; no worker runs in this test
    await available(x.rd, false);
    expect((await accept(x.rd, x.offerId)).status).toBe(409);
    expect(await job()).toBeUndefined();
    await drainOutbox();
    expect((await job())?.data).toMatchObject({ orderId: x.o.id });
  });

  it('a rider refused for being offline can be offered the same order again once back', async () => {
    const x = await offered();
    await available(x.rd, false);
    await accept(x.rd, x.offerId);
    expect((await dispatch(x.o.id)).result).toBe('no_rider');
    await available(x.rd, true);
    const d = await dispatch(x.o.id);
    expect(d).toMatchObject({ result: 'offered', rider_id: x.rd.id });
    expect(d.result === 'offered' && (await accept(x.rd, d.offer_id)).status).toBe(200);
  });

  it('keeps answering 200 to a repeated accept of an accepted offer, even when offline since', async () => {
    const x = await offered();
    expect((await accept(x.rd, x.offerId)).status).toBe(200);
    await available(x.rd, false);
    await silentFor(x.rd.id, 90);
    const r = await accept(x.rd, x.offerId);
    expect([r.status, r.body.idempotent_replay]).toEqual([200, true]);
    expect(await riderLoad(x.rd.id)).toBe(1);
  });

  it('an expired offer stays OFFER_EXPIRED for an offline rider', async () => {
    const x = await offered();
    await available(x.rd, false);
    await pool.query(`update dispatch_offers set created_at = clock_timestamp() - interval '40 seconds', expires_at = clock_timestamp() - interval '1 second' where id=$1`, [x.offerId]);
    expect((await accept(x.rd, x.offerId)).body.error.code).toBe('OFFER_EXPIRED');
    expect(await riderLoad(x.rd.id)).toBe(0);
  });
});

describe('races with accepting', () => {
  it('going offline while accepting: accepted before it, or refused after it, never in between', async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 16; i++) {
      const x = await offered();
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const [acc] = await Promise.all([
        wait(i % 2 ? i / 4 : 0).then(() => accept(x.rd, x.offerId)),
        wait(i % 2 ? 0 : i / 4).then(() => available(x.rd, false)),
      ]);
      seen.add(acc.status);
      if (acc.status === 200) {
        expect(await riderLoad(x.rd.id)).toBe(1);
        expect(await orderRow(x.o.id)).toMatchObject({ rider_id: x.rd.id });
      } else {
        expect(acc.body.error.code).toBe('RIDER_NOT_AVAILABLE');
        await expectReleased(x);
      }
    }
    expect(seen.size).toBeGreaterThan(0);
  });

  it('waits for a rider change already in progress, and then judges the committed state', async () => {
    const x = await offered();
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`update riders set status='OFFLINE' where id=$1`, [x.rd.id]);
      const p = accept(x.rd, x.offerId);
      await new Promise((r) => setTimeout(r, 100));
      await c.query('commit');
      const r = await p;
      expect([r.status, r.body.error?.code]).toEqual([409, 'RIDER_NOT_AVAILABLE']);
    } finally { c.release(); }
    await expectReleased(x);
  });

  it('time spent waiting for the rider row still counts against the deadline', async () => {
    const x = await offered();
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`select 1 from riders where id=$1 for update`, [x.rd.id]);
      await pool.query(`update dispatch_offers set expires_at = clock_timestamp() + interval '80 milliseconds' where id=$1`, [x.offerId]);
      const p = accept(x.rd, x.offerId);
      await new Promise((r) => setTimeout(r, 200));
      await c.query('commit');
      const r = await p;
      expect([r.status, r.body.error?.code]).toEqual([409, 'OFFER_EXPIRED']);
    } finally { c.release(); }
    expect(await riderLoad(x.rd.id)).toBe(0);
  });

  it('an unavailable accept racing expiry and cancellation frees the slot exactly once', async () => {
    for (let i = 0; i < 10; i++) {
      const x = await offered();
      await available(x.rd, false);
      await pool.query(`update dispatch_offers set expires_at = clock_timestamp() + interval '15 milliseconds' where id=$1`, [x.offerId]);
      await new Promise((r) => setTimeout(r, 8 + i));
      const [acc] = await Promise.all([
        accept(x.rd, x.offerId), accept(x.rd, x.offerId), expireOffer(x.offerId, 'race'),
        ...(i % 2 ? [api('POST', `/api/orders/${x.o.id}/status`, { token: x.a.restaurants[0]!.token, body: { status: 'CANCELLED' } })] : []),
      ]);
      expect(acc.status).toBe(409);
      expect(['EXPIRED', 'CANCELLED']).toContain(await offerStatus(x.offerId));
      expect(await riderLoad(x.rd.id)).toBe(0);
    }
  });

  it('timers, sweepers and dispatch expiring one offer together record it once', async () => {
    for (let i = 0; i < 5; i++) {
      const x = await offered();
      const row = (await pool.query(`select extract(epoch from expires_at - created_at)::float8 ttl from dispatch_offers where id=$1`, [x.offerId])).rows[0];
      expect(row.ttl).toBeCloseTo(config.OFFER_TTL_SECONDS, 1);
      await pool.query(`update dispatch_offers set created_at = clock_timestamp() - interval '40 seconds', expires_at = clock_timestamp() - interval '1 second' where id=$1`, [x.offerId]);
      await Promise.all([expireOffer(x.offerId), expireOffer(x.offerId), expireOverdueOffers(), expireOverdueOffers(), dispatchOrder(x.o.id)]);
      const n = (await pool.query(`select count(*) n from dispatch_events where offer_id=$1 and type='offer_expired'`, [x.offerId])).rows[0].n;
      expect(n).toBe(1);
    }
  });
});
