import { Worker } from 'bullmq';
import { afterEach, describe, expect, it } from 'vitest';
import { bullConnection, dispatchQueue, enqueueDispatch, enqueueKick, QUEUE } from '../../src/lib/queues';
import { dispatchOrder } from '../../src/modules/dispatch/engine';
import { actors, invariantsOk, readyOrder, uniqueCenter } from '../helpers';

afterEach(async () => { await invariantsOk(); });

const until = async (what: string, done: () => boolean | Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await done()) return;
  throw new Error(`timed out waiting for ${what}`);
};

/** A real worker on the real queue, for one order or rider only: jobs left by other tests are taken and ignored. */
function worker(key: string, run: () => Promise<unknown>) {
  const seen = { runs: 0, failed: 0, gaveUp: 0, completed: 0 };
  const mine = (data: any) => data.orderId === key || data.riderId === key;
  const w = new Worker(QUEUE.dispatch, async (job) => {
    if (!mine(job.data)) return null;
    seen.runs++;
    return run();
  }, { connection: bullConnection(), concurrency: 1 });
  w.on('completed', (job) => { if (mine(job.data)) seen.completed++; });
  w.on('failed', (job) => { if (job && mine(job.data)) { seen.failed++; if (job.attemptsMade >= job.opts.attempts!) seen.gaveUp++; } });
  /** Skips the pauses between attempts. */
  const hurry = async () => { for (const j of await dispatchQueue().getDelayed()) if (j && mine(j.data)) await j.promote().catch(() => undefined); };
  return { seen, hurry, close: () => w.close() };
}

async function waitingOrder() {
  const a = await actors({ riders: 1, near: uniqueCenter() });
  return { order: await readyOrder(a.customers[0]!, a.restaurants[0]!), rider: a.riders[0]! };
}

describe('a dispatch job that has failed for good', () => {
  it('does not stop the order from being dispatched once the database is back', async () => {
    const { order, rider } = await waitingOrder();
    let down = true;
    let result: any;
    const w = worker(order.id, async () => {
      if (down) throw new Error('database unavailable');
      return (result = await dispatchOrder(order.id, 'test'));
    });
    try {
      await enqueueDispatch(order.id, 'ready');
      await until('the last attempt to fail', async () => { await w.hurry(); return w.seen.gaveUp === 1; });
      expect(w.seen.runs).toBe(5);

      down = false;
      await enqueueDispatch(order.id, 'sweep'); // what the sweeper does every second for a waiting order
      await until('the order to be offered', () => result !== undefined);
      expect(result).toMatchObject({ result: 'offered', rider_id: rider.id });
    } finally { await w.close(); }
  });

  it('does not stop a rider from being considered again', async () => {
    const { rider } = await waitingOrder();
    let down = true;
    const w = worker(rider.id, async () => { if (down) throw new Error('database unavailable'); });
    try {
      await enqueueKick(rider.id);
      await until('the last attempt to fail', async () => { await w.hurry(); return w.seen.gaveUp === 1; });
      down = false;
      await enqueueKick(rider.id);
      await until('the rider to be considered', () => w.seen.completed === 1);
    } finally { await w.close(); }
  });
});

describe('dispatch jobs for the same order', () => {
  it('are queued once while one is waiting or being retried', async () => {
    const { order } = await waitingOrder();
    let down = true;
    await Promise.all(Array.from({ length: 10 }, () => enqueueDispatch(order.id, 'sweep')));
    const w = worker(order.id, async () => { if (down) throw new Error('database unavailable'); });
    try {
      await until('the first attempt to fail', () => w.seen.failed === 1);
      await enqueueDispatch(order.id, 'sweep');
      down = false;
      await until('the retry to succeed', async () => { await w.hurry(); return w.seen.completed === 1; });
      await new Promise((r) => setTimeout(r, 300)); // time for a second job to show itself
      expect(w.seen).toMatchObject({ runs: 2, completed: 1 });
    } finally { await w.close(); }
  });

  it('can be queued again after one has succeeded', async () => {
    const { order } = await waitingOrder();
    const w = worker(order.id, async () => undefined);
    try {
      await enqueueDispatch(order.id, 'ready');
      await until('the first job', () => w.seen.completed === 1);
      await enqueueDispatch(order.id, 'sweep');
      await until('the second job', () => w.seen.completed === 2);
    } finally { await w.close(); }
  });
});
