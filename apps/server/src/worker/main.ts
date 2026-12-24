
import { Worker } from 'bullmq';
import { config } from '../config';
import { logger } from '../lib/logger';
import { beat, claimTick, instanceId, signOff } from '../lib/instances';
import { closePools, pool } from '../db/pool';
import { redis } from '../lib/redis';
import { bullConnection, enqueueDispatch, QUEUE } from '../lib/queues';
import { dispatchDuration } from '../lib/metrics';
import { dispatchOrder, dueOrders, expireOffer, expireOverdueOffers, reconsiderNear, releaseSilentRiders } from '../modules/dispatch/engine';
import { CH } from '../modules/tracking/live';
import { computeZones } from '../modules/dispatch/surge';
import { drainOutbox, listenOutbox, relayPollMs } from './relay';

const id = instanceId;
const stats = { dispatched: 0, no_rider: 0, gave_up: 0, skipped: 0, unassigned: 0, expired_by_sweeper: 0, swept: 0, started_at: new Date().toISOString() };

const dispatchWorker = new Worker(QUEUE.dispatch, async (job) => {
  if (job.name === 'kick') {
    const ids = await reconsiderNear(job.data.riderId);
    for (const o of ids) await enqueueDispatch(o, 'capacity_available');
    return { reconsidered: ids.length };
  }
  const t = performance.now();
  const res = await dispatchOrder(job.data.orderId, job.data.reason);
  dispatchDuration.observe({ result: res.result }, (performance.now() - t) / 1000);
  if (res.result === 'offered') stats.dispatched++; else if (res.result === 'no_rider') stats.no_rider++; else if (res.result === 'gave_up') stats.gave_up++; else stats.skipped++;
  return res;
}, { connection: bullConnection(), concurrency: config.DISPATCH_CONCURRENCY });

const expiryWorker = new Worker(QUEUE.expiry, async (job) => ({ expired: await expireOffer(job.data.offerId, 'timer') }), {
  connection: bullConnection(), concurrency: 8,
});

for (const w of [dispatchWorker, expiryWorker]) {
  w.on('failed', (job, err) => logger.warn({ queue: w.name, job: job?.id, attempts: job?.attemptsMade, err: err.message }, 'job failed'));
  w.on('error', (err) => logger.error({ err: err.message, queue: w.name }, 'worker error'));
}

/** Run fn every ms without overlapping runs. */
function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let busy = false;
  const h = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (err: any) { logger.warn({ err: err?.message, task: name }, 'periodic task failed'); } finally { busy = false; }
  }, ms);
  return h;
}

const timers = [
  every(relayPollMs(), 'outbox', drainOutbox),
  // Fallback for delayed/missed expiry jobs and for orders waiting on retry.
  every(1000, 'sweep', async () => {
    stats.expired_by_sweeper += await expireOverdueOffers();
    const due = await dueOrders();
    for (const o of due) await enqueueDispatch(o, 'sweep');
    stats.swept += due.length;
  }),
  every(5000, 'zones', async () => { if (await claimTick('zones', 5000)) await computeZones(); }),
  every(5000, 'heartbeat', () => beat('worker', stats)),
  every(5000, 'silent-riders', async () => { if (await claimTick('silent-riders', 5000)) stats.unassigned += (await releaseSilentRiders()).length; }),
  every(5000, 'offline', async () => {
    if (!(await claimTick('offline', 5000))) return;
    // Announce riders that just crossed the offline threshold (UI only; eligibility is computed from last_seen at query time).
    const r = await pool.query(`select rider_id from rider_locations where last_seen between clock_timestamp() - make_interval(secs => $1 + 5) and clock_timestamp() - make_interval(secs => $1)`, [config.RIDER_OFFLINE_AFTER_SECONDS]);
    for (const row of r.rows) await redis.publish(CH.ops, JSON.stringify({ event: 'rider_offline', data: { rider_id: row.rider_id } }));
  }),
  every(10 * 60_000, 'retention', async () => {
    await pool.query(`delete from outbox where published_at < now() - interval '24 hours'`);
    await pool.query(`delete from dispatch_events where created_at < now() - interval '7 days'`);
    await pool.query(`delete from auth_sessions where expires_at < now() or revoked_at < now() - interval '7 days'`);
    await pool.query(`delete from idempotency_keys where expires_at < now()`);
    await pool.query(`delete from payment_rejections where created_at < now() - interval '7 days'`);
  }),
];

const unlisten = await listenOutbox();
await drainOutbox();
await beat('worker', stats).catch(() => undefined);
logger.info({ id, concurrency: config.DISPATCH_CONCURRENCY }, 'worker started');

let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ sig }, 'worker shutting down');
  timers.forEach(clearInterval);
  const t = setTimeout(() => process.exit(1), 15_000);
  await Promise.allSettled([dispatchWorker.close(), expiryWorker.close()]);
  unlisten();
  await signOff('worker');
  await closePools();
  redis.disconnect();
  clearTimeout(t);
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
