import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool';
import { redis } from '../../lib/redis';
import { registry } from '../../lib/metrics';
import { config } from '../../config';
import { routingStatus } from '../../lib/routing';
import { AppError } from '../../lib/errors';
import { instanceId, instances } from '../../lib/instances';

async function check<T>(fn: () => Promise<T>) {
  const t = performance.now();
  try { await fn(); return { status: 'up', latency_ms: Math.round((performance.now() - t) * 10) / 10 }; }
  catch (e: any) { return { status: 'down', error: e?.message?.slice(0, 120) }; }
}

/** Up while any worker is beating: they are interchangeable. Totals are summed over live workers. */
export async function workerHeartbeat() {
  const all = await instances('worker').catch(() => []);
  if (!all.length) return { status: 'down', last_beat: null, instances: [] };
  const latest = all.reduce((a, b) => (a.at > b.at ? a : b));
  const total: Record<string, number> = {};
  for (const w of all) for (const [k, v] of Object.entries(w)) if (typeof v === 'number' && k !== 'age_s') total[k] = (total[k] ?? 0) + v;
  return { status: latest.status, last_beat: latest.at, at: latest.at, age_s: latest.age_s, ...total, instances: all };
}

export async function healthRoutes(app: FastifyInstance) {
  app.get('/health/live', { schema: { tags: ['Health'], summary: 'Liveness' } }, async () => ({ status: 'ok' }));

  app.get('/health/ready', { schema: { tags: ['Health'], summary: 'Readiness (database + redis)' } }, async (_req, reply) => {
    const [db, rd] = await Promise.all([check(() => pool.query('select 1')), check(() => redis.ping())]);
    const ok = db.status === 'up' && rd.status === 'up';
    reply.code(ok ? 200 : 503);
    return { status: ok ? 'ready' : 'not_ready', database: db, redis: rd };
  });

  app.get('/health', { schema: { tags: ['Health'], summary: 'Component health' } }, async (_req, reply) => {
    const [db, rd, worker] = await Promise.all([check(() => pool.query('select 1')), check(() => redis.ping()), workerHeartbeat()]);
    const ok = db.status === 'up' && rd.status === 'up';
    reply.code(ok ? 200 : 503);
    return {
      status: ok ? (worker.status === 'up' ? 'ok' : 'degraded') : 'down',
      version: '1.0.0', uptime_s: Math.round(process.uptime()),
      components: { api: { status: 'up', instance: instanceId }, database: db, redis: rd, worker, routing: { status: routingStatus() } },
      features: { eval_endpoints: config.ENABLE_EVAL_ENDPOINTS, batching: config.BATCHING_ENABLED, surge: config.SURGE_ENABLED, rate_limit: config.RATE_LIMIT_ENABLED, llm: config.LLM_PROVIDER !== 'none' && !!config.LLM_API_KEY },
    };
  });

  app.get('/metrics', { schema: { tags: ['Health'], summary: 'Prometheus metrics (Bearer METRICS_TOKEN if configured)' } }, async (req, reply) => {
    if (config.METRICS_TOKEN && req.headers.authorization !== `Bearer ${config.METRICS_TOKEN}`) throw new AppError(401, 'UNAUTHORIZED', 'Metrics token required.');
    reply.header('content-type', registry.contentType);
    return registry.metrics();
  });
}
