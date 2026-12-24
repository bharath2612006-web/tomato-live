import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { pool } from '../../src/db/pool';
import { signToken } from '../../src/modules/auth/auth';
import { recomputeRoute } from '../../src/worker/routes';
import { actors, api, dispatch, expectStatus, invariantsOk, pay, placeOrder, readyOrder, riderLoad, uniqueCenter } from '../helpers';

afterEach(async () => { await invariantsOk(); });

type Who = 'customer' | 'restaurant' | 'admin';
type Stage = 'PLACED' | 'PAID' | 'ACCEPTED' | 'READY' | 'OFFERED' | 'ASSIGNED' | 'PICKED_UP';

/** An order brought to a stage through the API, with one rider (two slots) next to the restaurant. */
async function orderAt(stage: Stage) {
  const a = await actors({ riders: 1, near: uniqueCenter() });
  const [customer, restaurant, rider] = [a.customers[0]!, a.restaurants[0]!, a.riders[0]!];
  const adminId = randomUUID();
  await pool.query(`insert into users(id, role, name) values ($1,'ADMIN','Test admin')`, [adminId]);
  const tokens: Record<Who, string> = { customer: customer.token, restaurant: restaurant.token, admin: await signToken({ id: adminId, role: 'ADMIN' }) };
  const to = (id: string, status: string, token: string) => api('POST', `/api/orders/${id}/status`, { token, body: { status } });
  const o = await placeOrder(customer.token, restaurant.id);
  let offerId = '';
  const steps: Array<[Stage, () => Promise<unknown>]> = [
    ['PAID', async () => expectStatus(await pay(o.id, o.total), 200)],
    ['ACCEPTED', async () => expectStatus(await to(o.id, 'ACCEPTED', restaurant.token), 200)],
    ['READY', async () => expectStatus(await to(o.id, 'READY', restaurant.token), 200)],
    ['OFFERED', async () => { const d = await dispatch(o.id); if (d.result !== 'offered') throw new Error(`no offer: ${d.result}`); offerId = d.offer_id; }],
    ['ASSIGNED', async () => expectStatus(await api('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token }), 200)],
    ['PICKED_UP', async () => expectStatus(await to(o.id, 'PICKED_UP', rider.token), 200)],
  ];
  if (stage !== 'PLACED') for (const [name, step] of steps) { await step(); if (name === stage) break; }
  return { o, rider, customer, restaurant, offerId, tokens, cancel: (who: Who) => to(o.id, 'CANCELLED', tokens[who]) };
}

const ALLOWED: Record<Who, Stage[]> = {
  customer: ['PLACED', 'PAID', 'ACCEPTED'],
  restaurant: ['PLACED', 'PAID', 'ACCEPTED', 'READY', 'OFFERED', 'ASSIGNED'],
  admin: ['PLACED', 'PAID', 'ACCEPTED', 'READY', 'OFFERED', 'ASSIGNED', 'PICKED_UP'],
};
const STAGES = ALLOWED.admin;
const holdsSlot = (s: Stage) => s === 'OFFERED' || s === 'ASSIGNED' || s === 'PICKED_UP';

describe('cancelling, by everyone who may and at every stage', () => {
  for (const who of Object.keys(ALLOWED) as Who[]) for (const stage of STAGES) {
    const allowed = ALLOWED[who].includes(stage);
    it(`${who} at ${stage}: ${allowed ? 'cancelled, slot free, money back' : 'refused, nothing changes'}`, async () => {
      const x = await orderAt(stage);
      expect(await riderLoad(x.rider.id)).toBe(holdsSlot(stage) ? 1 : 0);

      if (!allowed) {
        expect(await x.cancel(who)).toMatchObject({ status: 409, body: { error: { code: 'CANCELLATION_NOT_ALLOWED' } } });
        expect(await riderLoad(x.rider.id)).toBe(holdsSlot(stage) ? 1 : 0);
        return;
      }
      // Pressed five times at once: one cancellation, one release.
      const answers = await Promise.all(Array.from({ length: 5 }, () => x.cancel(who)));
      expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(answers.filter((r) => r.body.changed)).toHaveLength(1);

      const row = (await pool.query(`select status, payment_status from orders where id=$1`, [x.o.id])).rows[0];
      expect(row).toEqual({ status: 'CANCELLED', payment_status: stage === 'PLACED' ? 'PENDING' : 'REFUNDED' });
      expect(await riderLoad(x.rider.id)).toBe(0);
      expect((await api('GET', `/api/riders/${x.rider.id}/offers`, { token: x.rider.token })).body).toEqual({ offers: [] });
      expect((await pool.query(`select 1 from rider_assignments where order_id=$1 and status='ACTIVE'`, [x.o.id])).rows).toEqual([]);
      if (holdsSlot(stage)) {
        // The freed slots are real: the rider can carry two orders again.
        for (let i = 0; i < 2; i++) {
          const next = await readyOrder(x.customer, x.restaurant);
          const d = await dispatch(next.id);
          if (d.result !== 'offered') throw new Error(`slot ${i + 1} not usable: ${d.result}`);
          expectStatus(await api('POST', `/api/riders/${x.rider.id}/offers/${d.offer_id}/accept`, { token: x.rider.token }), 200);
        }
        expect(await riderLoad(x.rider.id)).toBe(2);
      }
    });
  }

  it('one of two orders on a shared trip: only its slot is freed, and the rider\'s route keeps the other', async () => {
    const x = await orderAt('ASSIGNED');
    const second = await readyOrder(x.customer, x.restaurant);
    const d = await dispatch(second.id);
    if (d.result !== 'offered') throw new Error('not batched');
    expectStatus(await api('POST', `/api/riders/${x.rider.id}/offers/${d.offer_id}/accept`, { token: x.rider.token }), 200);
    expect(await riderLoad(x.rider.id)).toBe(2);
    expectStatus(await x.cancel('restaurant'), 200);
    expect(await riderLoad(x.rider.id)).toBe(1);
    await recomputeRoute(x.rider.id); // what the worker does on the cancellation event
    const stops = (await pool.query(`select stops from rider_routes where rider_id=$1`, [x.rider.id])).rows[0].stops as Array<{ order_id: string }>;
    expect([...new Set(stops.map((s) => s.order_id))]).toEqual([second.id]);
  });
});
