import { Redis } from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

export function createRedis(name: string, opts: { forBull?: boolean; subscriber?: boolean } = {}) {
  const r = new Redis(config.REDIS_URL, {
    connectionName: `tomato:${name}`,
    maxRetriesPerRequest: opts.forBull ? null : 3,
    enableAutoPipelining: !opts.forBull,
    // The check sends INFO after connecting, which Redis refuses once an early SUBSCRIBE got in first.
    enableReadyCheck: !opts.subscriber,
    retryStrategy: (times) => Math.min(times * 200, 3000),
  });
  r.on('error', (err) => logger.warn({ err: err.message, name }, 'redis error'));
  return r;
}

/** Pub/sub ignores the Redis database number, so channel names carry it: apps sharing a server stay apart. */
const db = new URL(config.REDIS_URL).pathname.slice(1) || '0';
export const channel = (name: string) => `${db}:${name}`;

/** Shared command connection (never used for SUBSCRIBE). */
export const redis = createRedis('cmd');
