import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { Queue } from 'bullmq';
import { pool } from '../../db/pool';
import { redis } from '../../lib/redis';
import { AppError, notFound } from '../../lib/errors';
import { doc, parse } from '../../lib/http';
import { bullConnection, QUEUE } from '../../lib/queues';
import { config } from '../../config';
import { actorOf, authenticate, requireRole } from '../auth/auth';
import { listen } from '../tracking/hub';
import { limited } from '../../lib/ratelimit';
import { openSse } from '../tracking/sse';
import { CH } from '../tracking/live';
import { DEFAULTS, PRESETS } from '../../../../../scripts/simulator/core';

const admin = [authenticate, requireRole('ADMIN'), limited('operations')];
const RunBody = z.object({
  preset: z.string().default('quick'),
  overrides: z.object({
    riders: z.number().int().min(1).max(500).optional(),
    restaurants: z.number().int().min(1).max(100).optional(),
    customers: z.number().int().min(1).max(1000).optional(),
    orders: z.number().int().min(1).max(2000).optional(),
    durationSec: z.number().int().min(5).max(900).optional(),
    riderCapacity: z.number().int().min(1).max(5).optional(),
    riderSpeedMps: z.number().min(1).max(200).optional(),
    acceptProbability: z.number().min(0).max(1).optional(),
    paymentSuccessProbability: z.number().min(0).max(1).optional(),
    riderOfflineProbability: z.number().min(0).max(1).optional(),
    prepSeconds: z.tuple([z.number().min(0), z.number().min(0)]).optional(),
    center: z.object({ lat: z.number(), lng: z.number() }).optional(),
    radiusM: z.number().int().min(200).max(15000).optional(),
    seed: z.number().int().optional(),
  }).default({}),
});
const RunParams = z.object({ id: z.string().regex(/^[a-z0-9-]{6,40}$/) });
let queue: Queue | undefined;
const simQueue = () => (queue ??= new Queue(QUEUE.sim, { connection: bullConnection() }));

export async function simRoutes(app: FastifyInstance) {
  if (!config.ENABLE_DEMO_FEATURES && !config.ENABLE_EVAL_ENDPOINTS) return;

  app.get('/api/sim/presets', { preHandler: admin, schema: doc({ tags: ['Simulation'], summary: 'Simulation presets and defaults' }) }, async () =>
    ({ defaults: { ...DEFAULTS }, presets: Object.entries(PRESETS).map(([id, p]) => ({ id, ...p })) }));

  app.post('/api/sim/runs', { preHandler: [...admin, limited('sim')], schema: doc({ tags: ['Simulation'], summary: 'Start a simulation run (executed by the sim runner via the public API)', body: RunBody }) }, async (req, reply) => {
    const body = parse(RunBody, req.body);
    if (!PRESETS[body.preset]) throw new AppError(400, 'UNKNOWN_PRESET', `Unknown preset ${body.preset}.`);
    const active = await redis.get('sim:active');
    if (active) throw new AppError(409, 'SIMULATION_RUNNING', 'A simulation is already running; stop it first.', { run_id: active });
    const id = randomUUID().slice(0, 13);
    const run = { id, preset: body.preset, overrides: body.overrides, status: 'queued', created_at: new Date().toISOString(), created_by: actorOf(req).id };
    await redis.set(`sim:run:${id}`, JSON.stringify(run), 'EX', 7 * 86400);
    await redis.lpush('sim:runs', id);
    await redis.ltrim('sim:runs', 0, 49);
    await simQueue().add('run', { id }, { jobId: `sim-${id}`, removeOnComplete: 100, removeOnFail: 100 });
    reply.code(202);
    return run;
  });

  app.get('/api/sim/runs', { preHandler: admin, schema: doc({ tags: ['Simulation'], summary: 'Recent runs' }) }, async () => {
    const ids = await redis.lrange('sim:runs', 0, 19);
    const runs = (await Promise.all(ids.map((id) => redis.get(`sim:run:${id}`)))).filter(Boolean).map((r) => { const x = JSON.parse(r!); delete x.report; return x; });
    return { runs, active: await redis.get('sim:active') };
  });

  app.get('/api/sim/runs/:id', { preHandler: admin, schema: doc({ tags: ['Simulation'], summary: 'Run status and live metrics', params: RunParams }) }, async (req) => {
    const { id } = parse(RunParams, req.params);
    const raw = await redis.get(`sim:run:${id}`);
    if (!raw) throw notFound('Simulation run');
    const run = JSON.parse(raw);
    delete run.report;
    return run;
  });

  app.get('/api/sim/runs/:id/report', { preHandler: admin, schema: doc({ tags: ['Simulation'], summary: 'Download the final report (JSON)', params: RunParams }) }, async (req, reply) => {
    const { id } = parse(RunParams, req.params);
    const raw = await redis.get(`sim:run:${id}`);
    if (!raw) throw notFound('Simulation run');
    reply.header('content-disposition', `attachment; filename="tomato-sim-${id}.json"`);
    return JSON.parse(raw);
  });

  app.post('/api/sim/runs/:id/control', { preHandler: [...admin, limited('sim')], schema: doc({ tags: ['Simulation'], summary: 'Pause / resume / stop a run', body: z.object({ action: z.enum(['pause', 'resume', 'stop']) }) }) }, async (req) => {
    const { id } = parse(RunParams, req.params);
    const { action } = parse(z.object({ action: z.enum(['pause', 'resume', 'stop']) }), req.body);
    if (!(await redis.exists(`sim:run:${id}`))) throw notFound('Simulation run');
    const key = `sim:control:${id}`;
    const before = await redis.set(key, action, 'EX', 3600, 'GET');
    if (before !== 'stop' || action === 'stop') return { id, action };
    await redis.set(key, 'stop', 'EX', 3600); // a stop is final: put it back
    return { id, action: 'stop' };
  });

  app.get('/api/sim/runs/:id/stream', { preHandler: admin, schema: doc({ tags: ['Simulation'], summary: 'Live run metrics (SSE)', params: RunParams }) }, async (req, reply) => {
    const { id } = parse(RunParams, req.params);
    const sse = openSse(req, reply, 'sim');
    if (!await listen(sse, CH.sim(id), (msg) => { const w = JSON.parse(msg); sse.send(w.event, w.data); })) return;
    const raw = await redis.get(`sim:run:${id}`);
    if (raw) { const r = JSON.parse(raw); delete r.report; sse.send('run', r); }
  });

  app.post('/api/sim/reset', { preHandler: [...admin, limited('sim')], schema: doc({ tags: ['Simulation'], summary: 'Delete simulation-tagged data only (users tagged sim:*)' }) }, async () => {
    if (await redis.get('sim:active')) throw new AppError(409, 'SIMULATION_RUNNING', 'Stop the running simulation before resetting.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sim = `select id from users where tag like 'sim:%'`;
      const del = await client.query(`delete from orders where customer_id in (${sim}) or restaurant_id in (${sim}) returning id`);
      // Riders still referenced by non-simulation orders are kept (marked offline) rather than breaking history.
      const kept = await client.query(`update riders set status='OFFLINE' where id in (${sim}) and id in (select rider_id from orders where rider_id is not null) returning id`);
      const users = await client.query(`delete from users where tag like 'sim:%' and id not in (select rider_id from orders where rider_id is not null) returning id`);
      await client.query('COMMIT');
      await redis.del('surge:zones');
      return { deleted_orders: del.rowCount, deleted_actors: users.rowCount, kept_riders: kept.rowCount };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });
}
