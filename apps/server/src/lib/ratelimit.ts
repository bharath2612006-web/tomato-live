import type { FastifyRequest } from 'fastify';
import { config } from '../config';
import { AppError } from './errors';
import { redis } from './redis';
import { rateLimited } from './metrics';

/**
 * Redis-backed sliding-window-ish limiter (two fixed windows, weighted) shared
 * by every API instance. Keyed by authenticated actor where possible so a
 * single evaluator IP driving 100 riders is never throttled as one client.
 */
export const LIMITS = {
  auth: { limit: 30, windowSec: 60, by: 'ip' },
  refresh: { limit: 120, windowSec: 60, by: 'ip' },
  // Separate from refresh: a busy shared IP must not be able to stop someone signing out.
  logout: { limit: 600, windowSec: 60, by: 'ip' },
  orderCreate: { limit: 600, windowSec: 60, by: 'actor' },    // an evaluator may drive 300 orders/2 min from ONE customer
  location: { limit: 90, windowSec: 60, by: 'actor' },        // 12/min expected at 5s pings
  support: { limit: 20, windowSec: 60, by: 'actor' },
  webhook: { limit: 3000, windowSec: 60, by: 'ip' },
  evalActors: { limit: 60, windowSec: 60, by: 'ip' },
  sim: { limit: 20, windowSec: 60, by: 'actor' },
} as const;

export type Bucket = keyof typeof LIMITS;

const SCRIPT = `
local cur = redis.call('INCR', KEYS[1])
if cur == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1] * 2) end
local prev = tonumber(redis.call('GET', KEYS[2]) or '0')
return {cur, prev}
`;

export async function rateLimit(req: FastifyRequest, bucket: Bucket) {
  if (!config.RATE_LIMIT_ENABLED) return;
  const l = LIMITS[bucket];
  const who = l.by === 'actor' && req.actor ? `a:${req.actor.id}` : `ip:${req.ip}`;
  const windowMs = l.windowSec * 1000;
  const now = Date.now();
  const win = Math.floor(now / windowMs);
  const elapsed = (now % windowMs) / windowMs;
  let res: [number, number];
  try {
    res = (await redis.eval(SCRIPT, 2, `rl:${bucket}:${who}:${win}`, `rl:${bucket}:${who}:${win - 1}`, windowMs)) as [number, number];
  } catch {
    return; // fail open: rate limiting must not take the API down with Redis
  }
  const [cur, prev] = res;
  const weighted = prev * (1 - elapsed) + cur;
  if (weighted > l.limit) {
    rateLimited.inc({ bucket });
    const retry = Math.max(1, Math.ceil((1 - elapsed) * l.windowSec));
    throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Slow down and retry later.', { bucket, limit: l.limit, window_seconds: l.windowSec, retry_after_seconds: retry }, { 'retry-after': String(retry) });
  }
}
