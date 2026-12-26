/**
 * Simulation runner process: executes lab runs (queued by the API) with the
 * same simulator core as the CLI, driving the REAL public API over HTTP.
 * Only actor creation is done directly (tagged sim:<run> for isolated reset).
 */
import { Worker } from 'bullmq';
import { config } from '../config';
import { logger } from '../lib/logger';
import { redis } from '../lib/redis';
import { closePools, pool } from '../db/pool';
import { bullConnection, QUEUE } from '../lib/queues';
import { createActors } from '../modules/eval/actors';
import { signToken } from '../modules/auth/auth';
import { CH } from '../modules/tracking/live';
import { PRESETS, runSimulation, type Control } from '../../../../scripts/simulator/core';

const worker = new Worker(QUEUE.sim, async (job) => {
  const id: string = job.data.id;
  const raw = await redis.get(`sim:run:${id}`);
  if (!raw) return;
  const run = JSON.parse(raw);
  const preset = PRESETS[run.preset]!;
  await redis.set('sim:active', id, 'EX', 3600);
  const control: Control = { paused: false, stopped: false };
  let stopping = false; // asked to; control.stopped is also set when a run ends by itself
  let ended = false;
  const save = async (patch: Record<string, unknown>) => {
    Object.assign(run, patch);
    await redis.set(`sim:run:${id}`, JSON.stringify(run), 'EX', 7 * 86400);
  };
  const poll = setInterval(async () => {
    const c = await redis.get(`sim:control:${id}`).catch(() => null);
    if (stopping || ended) return;
    if (c === 'pause' && !control.paused) { control.paused = true; await save({ status: 'paused' }); }
    if (c === 'resume' && control.paused) { control.paused = false; await save({ status: 'running' }); }
    if (c === 'stop') { stopping = control.stopped = true; control.paused = false; await save({ status: 'stopping' }); }
  }, 400);
  const admin = (await pool.query(`select id from users where role='ADMIN' order by created_at limit 1`)).rows[0];
  await save({ status: 'running', started_at: new Date().toISOString() });
  try {
    const result = await runSimulation({
      ...preset, ...run.overrides,
      apiUrl: config.API_URL, webhookSecret: config.WEBHOOK_SECRET,
      adminToken: async () => (admin ? signToken({ id: admin.id, role: 'ADMIN' }, 600) : undefined),
      actorsProvider: (n) => createActors({ ...n, radius_m: run.overrides?.radiusM ?? preset.radiusM ?? 3000, tag: `sim:${id}` }),
    }, (m) => {
      const msg = JSON.stringify({ event: 'metrics', data: m });
      void redis.publish(CH.sim(id), msg);
      void save({ metrics: m, status: stopping ? 'stopping' : control.paused ? 'paused' : m.phase === 'completed' ? 'completed' : 'running' });
    }, control);
    ended = true;
    await save({ status: control.stopped && result.metrics.phase === 'stopped' ? 'stopped' : 'completed', finished_at: new Date().toISOString(), metrics: result.metrics, report: result });
    await redis.publish(CH.sim(id), JSON.stringify({ event: 'done', data: { status: run.status, metrics: result.metrics } }));
  } catch (err: any) {
    ended = true;
    logger.error({ err: err?.message, id }, 'simulation failed');
    await save({ status: 'failed', error: err?.message });
    await redis.publish(CH.sim(id), JSON.stringify({ event: 'done', data: { status: 'failed', error: err?.message } }));
  } finally {
    clearInterval(poll);
    await redis.del('sim:active', `sim:control:${id}`);
  }
}, { connection: bullConnection(), concurrency: 1, lockDuration: 60_000 });

worker.on('error', (err) => logger.error({ err: err.message }, 'sim worker error'));
logger.info('simulation runner started');
const stop = async () => { await worker.close(); await closePools(); redis.disconnect(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
