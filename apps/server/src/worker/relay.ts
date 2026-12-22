import type pg from 'pg';
import { pool, withTx } from '../db/pool';
import { redis } from '../lib/redis';
import { logger } from '../lib/logger';
import { config } from '../config';
import { Coalescer } from '../lib/coalesce';
import { enqueueDispatch, enqueueKick, expiryQueue } from '../lib/queues';
import { CH, orderStreamKey } from '../modules/tracking/live';
import { publishOrderEta } from '../modules/tracking/snapshot';
import { recomputeRoute } from './routes';

type Ev = { type: string; order_id?: string; customer_id?: string; restaurant_id?: string; rider_id?: string; data?: any; at: string };

/** Map a domain event to the SSE event name used on each audience channel. */
function wireName(e: Ev): { order?: string; actor?: string; ops: string } {
  switch (e.type) {
    case 'order.created': return { actor: 'order_created', ops: 'order_created' };
    case 'payment.succeeded': return { order: 'payment_status', actor: 'payment_status', ops: 'payment_verified' };
    case 'payment.failed': return { order: 'payment_status', actor: 'payment_status', ops: 'payment_failed' };
    case 'order.status': return { order: 'order_status', actor: 'order_status', ops: 'order_status' };
    case 'order.ready': return { order: 'order_status', actor: 'order_status', ops: 'order_ready' };
    case 'order.assigned': return { order: 'rider_assigned', actor: 'rider_assigned', ops: 'rider_assigned' };
    case 'order.delivered': return { order: 'order_delivered', actor: 'order_delivered', ops: 'order_delivered' };
    case 'order.cancelled': return { order: 'order_cancelled', actor: 'order_cancelled', ops: 'order_cancelled' };
    case 'offer.created': return { order: 'dispatch_update', actor: 'offer_created', ops: 'offer_issued' };
    case 'offer.expired': return { order: 'dispatch_update', actor: 'offer_expired', ops: 'offer_expired' };
    case 'offer.rejected': return { order: 'dispatch_update', actor: 'offer_rejected', ops: 'offer_rejected' };
    case 'offer.cancelled': return { actor: 'offer_cancelled', ops: 'offer_cancelled' };
    case 'rider.capacity_freed': return { ops: 'capacity_freed' };
    default: return { ops: e.type.replace('.', '_') };
  }
}

const STAGE_EVENTS = new Set(['payment.succeeded', 'order.status', 'order.ready', 'order.assigned']);

/**
 * Derived, best-effort work (ETA push, stop sequence). It reads the database several times per
 * event, so it runs beside the relay, newest state per order/rider, instead of holding the relay up.
 */
const etaRefresh: Coalescer<string, true> = new Coalescer<string, true>({
  concurrency: 4, batchSize: 1,
  work: async ([[orderId]]: any) => publishOrderEta(orderId, () => etaRefresh.superseded(orderId)),
  onError: (err: any, [[orderId]]: any) => logger.warn({ err: err?.message, order_id: orderId }, 'eta publish failed'),
});
const routeRefresh = new Coalescer<string, boolean>({
  concurrency: 4, batchSize: 1,
  merge: (a, b) => a || b, // keep a pending "announce this batch" flag
  work: async ([[riderId, announce]]: any) => { await recomputeRoute(riderId, announce); },
  onError: (err: any, [[riderId]]: any) => logger.warn({ err: err?.message, rider_id: riderId }, 'route refresh failed'),
});
export const derivedIdle = () => Promise.all([etaRefresh.idle(), routeRefresh.idle()]);

async function publish(e: Ev) {
  const w = wireName(e);
  const data = { order_id: e.order_id, rider_id: e.rider_id, at: e.at, ...(e.data ?? {}) };
  if (e.order_id && w.order) {
    // Durable, replayable per-order stream (Last-Event-ID), then live fan-out.
    const key = orderStreamKey(e.order_id);
    const id = await redis.xadd(key, 'MAXLEN', '~', '200', '*', 'event', w.order, 'data', JSON.stringify(data));
    await redis.expire(key, 24 * 3600);
    // Stage changed: give the customer a fresh ETA soon (best effort; pings refresh it too). Pushed in the
    // same tick as the status event, so an ETA for the previous stage can never be published after it.
    if (STAGE_EVENTS.has(e.type)) etaRefresh.push(e.order_id, true);
    await redis.publish(CH.order(e.order_id), JSON.stringify({ id, event: w.order, data }));
  }
  if (w.actor) {
    const audience = new Set<string>();
    if (e.customer_id && !e.type.startsWith('offer.')) audience.add(e.customer_id);
    if (e.restaurant_id && !e.type.startsWith('offer.')) audience.add(e.restaurant_id);
    if (e.rider_id && (e.type.startsWith('offer.') || e.type.startsWith('order.'))) audience.add(e.rider_id);
    for (const a of audience) await redis.publish(CH.user(a), JSON.stringify({ event: w.actor, data }));
  }
  await redis.publish(CH.ops, JSON.stringify({ event: w.ops, data: { type: e.type, ...data } }));
}

/** Side effects driven by events (all idempotent / deduplicated). */
async function react(e: Ev) {
  switch (e.type) {
    case 'order.ready':
      await enqueueDispatch(e.order_id!, 'ready');
      break;
    case 'offer.created': {
      const ms = Math.max(0, new Date(e.data.expires_at).getTime() - Date.now()) + 250;
      await expiryQueue().add('expire', { offerId: e.data.offer_id }, { jobId: `expire-${e.data.offer_id}`, delay: ms });
      break;
    }
    case 'offer.expired':
    case 'offer.rejected':
      await enqueueDispatch(e.order_id!, e.type);
      break;
    case 'rider.capacity_freed':
      await enqueueKick(e.rider_id!);
      break;
    case 'order.assigned':
    case 'order.status':
    case 'order.delivered':
    case 'order.cancelled':
      if (e.rider_id) routeRefresh.push(e.rider_id, e.type === 'order.assigned');
      break;
  }
}

const RELAY_LOCK = 727275;
const BATCH = 200;
const PARALLEL_GROUPS = 16;
let draining = false;
let again = false;

/**
 * Drain the outbox: lock a batch, publish, mark published.
 *
 * Order: events of one order must reach customers in commit order, so only one worker relays at a
 * time (a transaction-scoped advisory lock; if it dies the lock goes with its connection and the
 * next worker takes over), and within a batch each order's events are published one after another.
 * Different orders are independent and run in parallel.
 *
 * Delivery is at-least-once: a crash between publish and commit re-publishes, and every consumer
 * is idempotent.
 */
export async function drainOutbox() {
  if (draining) { again = true; return; }
  draining = true;
  try {
    do {
      again = false;
      const full = await withTx(async (tx) => {
        if (!(await tx.query(`select pg_try_advisory_xact_lock($1) ok`, [RELAY_LOCK])).rows[0].ok) return false;
        const rows = (await tx.query(`select id, payload from outbox where published_at is null order by id limit $1 for update skip locked`, [BATCH])).rows as OutboxRow[];
        if (!rows.length) return false;
        const { done, failed } = await publishBatch(rows, async (e) => { await publish(e); await react(e); });
        if (done.length) await tx.query(`update outbox set published_at = clock_timestamp() where id = any($1::bigint[])`, [done]);
        // Retry on the next drain; after 10 attempts park it (visible in ops via attempts).
        if (failed.length) await tx.query(`update outbox set attempts = attempts + 1, published_at = case when attempts + 1 >= 10 then clock_timestamp() end where id = any($1::bigint[])`, [failed]);
        return rows.length === BATCH && !failed.length;
      }).catch((err) => { logger.warn({ err: err.message }, 'outbox drain failed'); return false; });
      if (full) again = true;
    } while (again);
  } finally {
    draining = false;
  }
}

export type OutboxRow = { id: number; payload: Ev };

/** Publish rows in parallel across orders and in sequence within one; a failure holds back only that order's later events. */
export async function publishBatch(rows: OutboxRow[], handle: (e: Ev) => Promise<void>) {
  const groups = new Map<string, OutboxRow[]>();
  for (const row of rows) {
    const key = row.payload.order_id ?? row.payload.rider_id ?? String(row.id);
    const g = groups.get(key);
    if (g) g.push(row); else groups.set(key, [row]);
  }
  const done: number[] = [];
  const failed: number[] = [];
  const todo = [...groups.values()];
  await Promise.all(Array.from({ length: Math.min(PARALLEL_GROUPS, todo.length) }, async () => {
    for (let g = todo.shift(); g; g = todo.shift()) {
      for (const row of g) {
        try {
          await handle(row.payload);
          done.push(row.id);
        } catch (err) {
          logger.warn({ err, id: row.id, type: row.payload.type }, 'outbox publish failed');
          failed.push(row.id);
          break;
        }
      }
    }
  }));
  return { done, failed };
}

/** LISTEN for new events; reconnects after a database restart (polling covers the gap). */
export async function listenOutbox() {
  let stopped = false;
  let current: pg.PoolClient | undefined;
  const connect = async () => {
    const client = await pool.connect();
    let released = false;
    const drop = (err?: Error) => { if (!released) { released = true; client.release(err ?? true); } };
    client.on('error', (err) => {
      logger.warn({ err: err.message }, 'outbox listener lost; reconnecting');
      drop(err);
      if (!stopped) setTimeout(retry, 1000);
    });
    await client.query('LISTEN outbox').catch((err) => { drop(err); throw err; });
    let scheduled = false;
    client.on('notification', () => {
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => { scheduled = false; void drainOutbox(); });
    });
    current = client;
    if (stopped) drop();
  };
  const retry = () => { if (!stopped) connect().catch(() => setTimeout(retry, 1000)); };
  await connect().catch(() => { setTimeout(retry, 1000); });
  return () => { stopped = true; try { current?.release(true); } catch { /* already released */ } };
}

export const relayPollMs = () => (config.NODE_ENV === 'test' ? 100 : 500);
