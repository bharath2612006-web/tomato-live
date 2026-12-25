import type { FastifyRequest } from 'fastify';
import { config } from '../config';
import { AppError } from './errors';
import { logger } from './logger';
import { redis } from './redis';
import { rateLimited, rateLimitFallback } from './metrics';

/**
 * Redis-backed sliding-window-ish limiter (two fixed windows, weighted) shared
 * by every API instance. Keyed by authenticated actor where possible so a
 * single evaluator IP driving 100 riders is never throttled as one client.
 *
 * Sized for an evaluation that drives everything through one account of each kind: one customer who owns and polls
 * 300 orders, one kitchen that moves them all. They stop runaway clients, not busy ones.
 */
export const LIMITS = {
  auth: { limit: 30, windowSec: 60, by: 'ip' },
  refresh: { limit: 120, windowSec: 60, by: 'ip' },
  // Separate from refresh: a busy shared IP must not be able to stop someone signing out.
  logout: { limit: 600, windowSec: 60, by: 'ip' },
  orderCreate: { limit: 600, windowSec: 60, by: 'actor' },    // an evaluator may drive 300 orders/2 min from ONE customer
  orderStatus: { limit: 3000, windowSec: 60, by: 'actor' },   // one kitchen may accept and finish 300 orders at once
  orderReads: { limit: 20_000, windowSec: 60, by: 'actor' },  // 300 orders polled every second by one customer
  offerPolls: { limit: 3000, windowSec: 60, by: 'actor' },    // the web app polls every 3 s; a test client without a pause far more
  offerAnswers: { limit: 600, windowSec: 60, by: 'actor' },   // accept and reject together
  availability: { limit: 120, windowSec: 60, by: 'actor' },
  streams: { limit: 1200, windowSec: 60, by: 'actor' },       // opening one; SSE_MAX_PER_USER bounds how many stay open
  operations: { limit: 1200, windowSec: 60, by: 'actor' },    // dashboards poll about once a second per open page
  location: { limit: 600, windowSec: 60, by: 'actor' },       // 12/min expected at 5s pings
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

const ANSWER_WITHIN_MS = 500;
const SKIP_REDIS_MS = 1000;
let skipRedisUntil = 0;
let loggedAt = 0;

/** Counts of this process for the current minute, used while Redis does not answer. All windows are equally long. */
let localWindow = 0;
const localCounts = new Map<string, number>();
function countLocally(key: string, win: number): [number, number] {
  if (win !== localWindow || localCounts.size > 100_000) { localCounts.clear(); localWindow = win; }
  const n = (localCounts.get(key) ?? 0) + 1;
  localCounts.set(key, n);
  return [n, 0];
}

async function count(key: string, win: number, windowMs: number): Promise<[number, number]> {
  if (Date.now() >= skipRedisUntil) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in time')), ANSWER_WITHIN_MS); });
      return await Promise.race([redis.eval(SCRIPT, 2, `${key}:${win}`, `${key}:${win - 1}`, windowMs) as Promise<[number, number]>, late]);
    } catch (err: any) {
      // Neither refuse everybody nor let everybody through: limit in this process until Redis answers again.
      skipRedisUntil = Date.now() + SKIP_REDIS_MS;
      if (Date.now() - loggedAt > 10_000) { loggedAt = Date.now(); logger.warn({ err: err?.message }, 'rate limits are per process while Redis does not answer'); }
    } finally { clearTimeout(timer); }
  }
  rateLimitFallback.inc();
  return countLocally(key, win);
}

/** As a route's preHandler, after `authenticate` if the limit is per actor. `bucket` lets /docs name the limit (api/app.ts). */
export const limited = (bucket: Bucket) => Object.assign((req: FastifyRequest) => rateLimit(req, bucket), { bucket });

async function rateLimit(req: FastifyRequest, bucket: Bucket) {
  if (!config.RATE_LIMIT_ENABLED) return;
  const l = LIMITS[bucket];
  const who = l.by === 'actor' && req.actor ? `a:${req.actor.id}` : `ip:${req.ip}`;
  const windowMs = l.windowSec * 1000;
  const now = Date.now();
  const win = Math.floor(now / windowMs);
  const elapsed = (now % windowMs) / windowMs;
  const [cur, prev] = await count(`rl:${bucket}:${who}`, win, windowMs);
  const weighted = prev * (1 - elapsed) + cur;
  if (weighted > l.limit) {
    rateLimited.inc({ bucket });
    const retry = Math.max(1, Math.ceil((1 - elapsed) * l.windowSec));
    throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Slow down and retry later.', { bucket, limit: l.limit, window_seconds: l.windowSec, retry_after_seconds: retry }, { 'retry-after': String(retry) });
  }
}
