export {};
const { config, configWarnings } = await import('../config');
const { logger } = await import('../lib/logger');
const { buildApp } = await import('./app');
const { closePools } = await import('../db/pool');
const { redis } = await import('../lib/redis');
const { beat, signOff } = await import('../lib/instances');
const { processCounters } = await import('../lib/metrics');
const { runtimeStats } = await import('../lib/runtime-stats');

const app = await buildApp();
await app.listen({ port: config.PORT, host: config.HOST });
logger.info({ port: config.PORT, eval: config.ENABLE_EVAL_ENDPOINTS }, 'api listening');
for (const w of configWarnings(config)) logger.warn(w);

const report = async () => { await beat('api', { ...(await processCounters()), runtime: runtimeStats() }).catch(() => undefined); };
const reporter = setInterval(report, 5000);
await report();

let stopping = false;
const shutdown = async (sig: string) => {
  if (stopping) return;
  stopping = true;
  logger.info({ sig }, 'shutting down api');
  const t = setTimeout(() => process.exit(1), 10_000);
  clearInterval(reporter);
  await signOff('api');
  await app.close().catch(() => undefined);
  await closePools();
  redis.disconnect();
  clearTimeout(t);
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
