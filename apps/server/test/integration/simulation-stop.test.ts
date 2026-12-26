import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runSimulation, type Metrics } from '../../../../scripts/simulator/core';
import { pool } from '../../src/db/pool';
import { redis } from '../../src/lib/redis';
import { signToken } from '../../src/modules/auth/auth';
import { api, getApp, SECRET, uniqueCenter } from '../helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Orders far apart and slow kitchens: a run that is nearly always waiting for something. */
async function slowRun(until: 'orders_created' | 'orders_accepted_by_restaurant') {
  const app = await getApp();
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const control = { paused: false, stopped: false };
  let now: Metrics | undefined;
  const run = runSimulation({
    apiUrl: `http://127.0.0.1:${(app.server.address() as { port: number }).port}`, webhookSecret: SECRET, center: uniqueCenter(),
    riders: 2, restaurants: 1, customers: 3, orders: 3, durationSec: 30, prepSeconds: [20, 20],
  }, (m) => { now = m; }, control);
  while (!now?.[until]) await sleep(20);
  return { run, control };
}

describe('stopping a simulation', () => {
  for (const [name, until, paused] of [
    ['a running one', 'orders_accepted_by_restaurant', false],
    ['a paused one', 'orders_accepted_by_restaurant', true],
    ['one whose order is not paid yet', 'orders_created', false],
  ] as const) {
    it(`ends ${name} within 2 s, sends nothing new and leaves no order open`, async () => {
      const { run, control } = await slowRun(until);
      if (paused) { control.paused = true; await sleep(500); }
      const t = Date.now();
      control.stopped = true;
      const { metrics, orders } = await run;
      expect(Date.now() - t).toBeLessThan(2000);
      expect(metrics).toMatchObject({ phase: 'stopped', orders_created: 1, orders_ready: 0 });
      const left = await pool.query(`select status from orders where id = any($1)`, [orders.map((o) => o.id)]);
      expect(left.rows).toEqual([{ status: 'CANCELLED' }]);
    });
  }

  it('cannot be undone by a pause or resume that arrives before the runner has seen it', async () => {
    const id = randomUUID().slice(0, 13);
    const token = await signToken({ id: randomUUID(), role: 'ADMIN' }, 60);
    await redis.set(`sim:run:${id}`, '{}', 'EX', 60);
    const send = (action: string) => api('POST', `/api/sim/runs/${id}/control`, { token, body: { action } });
    expect((await send('pause')).body).toEqual({ id, action: 'pause' });
    expect((await send('stop')).body).toEqual({ id, action: 'stop' });
    for (const late of ['pause', 'resume']) expect((await send(late)).body).toEqual({ id, action: 'stop' });
    expect(await redis.get(`sim:control:${id}`)).toBe('stop');
  });
});
