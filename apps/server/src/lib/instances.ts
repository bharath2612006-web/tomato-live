import { hostname } from 'node:os';
import { redis } from './redis';

/** Unique per process: container hostname + pid. */
export const instanceId = `${hostname()}:${process.pid}`;
type Kind = 'api' | 'worker';
export type Beat = { id: string; at: string; [k: string]: unknown };
const key = (kind: Kind) => `heartbeats:${kind}`;
const FORGET_AFTER_S = 60;

/** Every process reports under its own field, so one instance can never hide another one's failure. */
export const beat = (kind: Kind, stats: Record<string, unknown>) =>
  redis.hset(key(kind), instanceId, JSON.stringify({ id: instanceId, at: new Date().toISOString(), ...stats }));

/** Called on a clean shutdown, so that a planned stop does not show up as a stale instance. */
export const signOff = (kind: Kind) => redis.hdel(key(kind), instanceId).catch(() => 0);

export async function instances(kind: Kind): Promise<Array<Beat & { age_s: number; status: 'up' | 'stale' }>> {
  const all = Object.values(await redis.hgetall(key(kind))).map((v) => JSON.parse(v) as Beat);
  const aged = all.map((b) => ({ ...b, age_s: Math.round((Date.now() - Date.parse(b.at)) / 1000) }));
  const gone = aged.filter((b) => b.age_s > FORGET_AFTER_S).map((b) => b.id);
  if (gone.length) await redis.hdel(key(kind), ...gone);
  return aged.filter((b) => b.age_s <= FORGET_AFTER_S)
    .map((b) => ({ ...b, status: b.age_s < 15 ? 'up' as const : 'stale' as const }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** True for exactly one process per period: for periodic jobs that need to run once, not once per worker. */
export const claimTick = async (name: string, periodMs: number) =>
  (await redis.set(`tick:${name}`, instanceId, 'PX', Math.round(periodMs * 0.9), 'NX')) === 'OK';
