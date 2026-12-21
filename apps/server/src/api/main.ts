export {};
const { config } = await import('../config');
const { logger } = await import('../lib/logger');
const { buildApp } = await import('./app');
const { pool } = await import('../db/pool');
const { redis } = await import('../lib/redis');

const app = await buildApp();
await app.listen({ port: config.PORT, host: config.HOST });
logger.info({ port: config.PORT, eval: config.ENABLE_EVAL_ENDPOINTS }, 'api listening');

let stopping = false;
const shutdown = async (sig: string) => {
  if (stopping) return;
  stopping = true;
  logger.info({ sig }, 'shutting down api');
  const t = setTimeout(() => process.exit(1), 10_000);
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  redis.disconnect();
  clearTimeout(t);
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
