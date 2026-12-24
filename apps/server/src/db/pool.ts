import pg from 'pg';
import { config } from '../config';
import { logger } from '../lib/logger';

// Return int8 (bigint, count(*)) as JS numbers; values here are always small.
pg.types.setTypeParser(20, (v) => Number(v));

const makePool = (max: number, name: string) => new pg.Pool({
  connectionString: config.DATABASE_URL,
  max,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: config.DATABASE_ACQUIRE_TIMEOUT_MS,
  statement_timeout: 15_000,
  application_name: name,
  // Short OLTP queries: JIT compilation cost 30-120 ms on the 100k-rider KNN query
  // versus ~10 ms without it (see docs/performance-results.md).
  options: '-c jit=off',
});
const service = process.env.SERVICE_NAME ?? 'tomato';
export const pool = makePool(config.DATABASE_POOL_MAX, service);
/** Bulkhead for the high-frequency ping path (connections are opened lazily, so other processes pay nothing). */
export const locationPool = makePool(config.LOCATION_POOL_MAX, `${service}:location`);
for (const p of [pool, locationPool]) {
  p.on('error', (err) => logger.error({ err }, 'pg pool error'));
  // The pool listens only to idle connections. If the database drops one that is in use, its query fails and is
  // handled there; without a listener the same error would also end the process.
  p.on('connect', (c) => c.on('error', (err) => logger.warn({ err: err.message }, 'database connection lost')));
}
export const closePools = () => Promise.allSettled([pool.end(), locationPool.end()]);

const OVERLOAD_CODES = new Set([
  '57014',                            // statement_timeout
  '53300', '57P01', '57P02', '57P03', // too many connections, shutting down, cannot connect now
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
]);
/** The database (or Redis) is saturated or restarting: the request can be retried as is. */
export function isOverload(err: any): boolean {
  return OVERLOAD_CODES.has(err?.code)
    || /timeout exceeded when trying to connect|connection terminated/i.test(err?.message ?? '')
    || err?.name === 'MaxRetriesPerRequestError';
}

export type Db = pg.Pool | pg.PoolClient;
export type Tx = pg.PoolClient;

export async function query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = [], db: Db = pool) {
  return db.query<T>(text, params as any[]);
}

export async function one<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = [], db: Db = pool): Promise<T | undefined> {
  const r = await db.query<T>(text, params as any[]);
  return r.rows[0];
}

const commitHooks = new WeakMap<Tx, Set<() => void>>();
/** Run fn once if and when this withTx transaction commits (the same function registers only once). */
export function afterCommit(tx: Tx, fn: () => void) { commitHooks.get(tx)?.add(fn); }

const RETRYABLE = new Set(['40001', '40P01']); // serialization_failure, deadlock_detected

/**
 * Run fn inside a READ COMMITTED transaction. Retries on deadlock /
 * serialization failure (safe: the whole transaction is re-executed).
 */
export async function withTx<T>(fn: (tx: Tx) => Promise<T>, opts: { retries?: number } = {}): Promise<T> {
  const retries = opts.retries ?? 4;
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      const hooks = new Set<() => void>();
      commitHooks.set(client, hooks);
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      hooks.forEach((fn) => fn());
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (RETRYABLE.has(err?.code) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 10 * 2 ** attempt + Math.random() * 20));
        continue;
      }
      throw err;
    } finally {
      commitHooks.delete(client);
      client.release();
    }
  }
}
