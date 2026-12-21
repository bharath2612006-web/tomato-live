import { Redis } from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

export function createRedis(name: string, opts: { forBull?: boolean } = {}) {
  const r = new Redis(config.REDIS_URL, {
    connectionName: `tomato:${name}`,
    maxRetriesPerRequest: opts.forBull ? null : 3,
    enableAutoPipelining: !opts.forBull,
    retryStrategy: (times) => Math.min(times * 200, 3000),
  });
  r.on('error', (err) => logger.warn({ err: err.message, name }, 'redis error'));
  return r;
}

/** Shared command connection (never used for SUBSCRIBE). */
export const redis = createRedis('cmd');
