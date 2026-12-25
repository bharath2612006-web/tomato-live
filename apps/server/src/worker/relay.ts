import { withTx } from '../db/pool';
import { createRedis, redis } from '../lib/redis';
import { OUTBOX_WAKE } from '../lib/outbox';
import { logger } from '../lib/logger';
import { config } from '../config';
import { Coalescer } from '../lib/coalesce';
import { enqueueDispatch, enqueueKick, expiryQueue } from '../lib/queues';
import { CH, orderStreamKey, publishToOrder } from '../modules/tracking/live';
import { publishOrderEta } from '../modules/tracking/snapshot';
import { recomputeRoute } from './routes';

type Ev = { type: string; order_id?: string; customer_id?: string; restaurant_id?: string; rider_id?: string; data?: any; at: string };

/** Map a domain event to the SSE event name used on each audience channel. */
function wireName(e: Ev): { order?: string; actor?: string; ops: string } {
  switch (e.type) {
    case 'order.created': return { actor: 'order_created', ops: 'order_created' };
    case 'payment.succeeded': return { order: 'payment_status', actor: 'payment_status', ops: 'payment_verified' };
    case 'payment.failed': return { order: 'payment_status', actor: 'payment_status', ops: 'payment_failed' };
    case 'payment.refunded': return { order: 'payment_status', actor: 'payment_status', ops: 'payment_refunded' };
    case 'order.unassigned': return { order: 'rider_unassigned', actor: 'rider_unassigned', ops: 'rider_unassigned' };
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

const STAGE_EVENTS = new Set(['payment.succeeded', 'order.status', 'order.ready', 'order.assigned', 'order.unassigned']);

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

async function publish(e: Ev, seq: number) {
  const w = wireName(e);
  const data = { order_id: e.order_id, rider_id: e.rider_id, at: e.at, ...(e.data ?? {}) };
  if (e.order_id && w.order) {
    // Durable, replayable per-order stream (Last-Event-ID), then live fan-out.
    const key = orderStreamKey(e.order_id);
    // The customer learns who the rider is on assignment, not who was merely asked.
    const seen = e.type.startsWith('offer.') ? { ...data, rider_id: undefined } : data;
    await redis.xadd(key, 'MAXLEN', '~', '200', '*', 'event', w.order, 'data', JSON.stringify(seen), 'seq', seq);
    await redis.expire(key, 24 * 3600);
    // Stage changed: give the customer a fresh ETA soon (best effort; pings refresh it too). Pushed in the
    // same tick as the status event, so an ETA for the previous stage can never be published after it.
    if (STAGE_EVENTS.has(e.type)) etaRefresh.push(e.order_id, true);
    await publishToOrder(e.order_id, { seq, event: w.order, data: seen });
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
    case 'offer.cancelled':
      // Also sent when the order itself was cancelled; only a refused accept needs a new search.
      if (e.data?.redispatch) await enqueueDispatch(e.order_id!, e.type);
      break;
    case 'rider.capacity_freed':
      await enqueueKick(e.rider_id!);
      break;
    case 'order.unassigned':
      await enqueueDispatch(e.order_id!, e.type);
      routeRefresh.push(e.rider_id!, false);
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
export const MAX_ATTEMPTS = 10;
const MAX_WAIT_S = 60;
const OUTAGE_PAUSE_MS = 1000;
let draining = false;
let again = false;
let pausedUntil = 0;

/** Redis is away or takes no writes. Says nothing about the event that happened to be sent. */
const isOutage = (err: any) => err?.name === 'MaxRetriesPerRequestError'
  || /^(OOM|READONLY|LOADING|MISCONF|MASTERDOWN|NOREPLICAS|CLUSTERDOWN)\b|connection is closed|stream isn't writeable|command timed out|ECONNRE|ETIMEDOUT|EPIPE/i.test(err?.message ?? '');

/**
 * Drain the outbox: lock a batch, publish, mark published.
 *
 * Order: events of one order must reach customers in commit order, so only one worker relays at a
 * time (a transaction-scoped advisory lock; if it dies the lock goes with its connection and the
 * next worker takes over), and within a batch each order's events are published one after another.
 * Different orders are independent and run in parallel.
 *
 * Failures: an event that fails is tried again after 1, 2, 4 ... 60 s. After MAX_ATTEMPTS it is parked as failed
 * until an administrator sends it again. Until it is published, later events of the same order wait. While
 * Redis is away nothing is counted as an attempt.
 *
 * Delivery is at-least-once: a crash between publish and commit re-publishes, and every consumer
 * is idempotent.
 */
export async function drainOutbox() {
  if (draining) { again = true; return; }
  if (Date.now() < pausedUntil) return;
  draining = true;
  try {
    do {
      again = false;
      const full = await withTx(async (tx) => {
        if (!(await tx.query(`select pg_try_advisory_xact_lock($1) ok`, [RELAY_LOCK])).rows[0].ok) return false;
        const rows = (await tx.query(
          `select o.id, o.payload from outbox o
            where o.published_at is null and o.failed_at is null and (o.next_attempt_at is null or o.next_attempt_at <= clock_timestamp())
              and not exists (select 1 from outbox p where p.aggregate_id = o.aggregate_id and p.id < o.id
                                 and p.published_at is null and p.attempts > 0 and (p.failed_at is not null or p.next_attempt_at > clock_timestamp()))
            order by o.id limit $1 for update of o skip locked`, [BATCH])).rows as OutboxRow[];
        if (!rows.length) return false;
        const { done, failed } = await publishBatch(rows, async (e, id) => { await publish(e, id); await react(e); });
        if (done.length) await tx.query(`update outbox set published_at = clock_timestamp() where id = any($1::bigint[])`, [done]);
        if (!failed.length) return rows.length === BATCH;
        if (failed.some((f) => isOutage(f.err)) || !(await redis.ping().then(() => true, () => false))) {
          pausedUntil = Date.now() + OUTAGE_PAUSE_MS;
          logger.warn({ waiting: rows.length - done.length }, 'Redis is unavailable; events stay in the outbox');
          return false;
        }
        const marked = await tx.query(
          `update outbox o set attempts = o.attempts + 1, last_error = f.error,
                  failed_at = case when o.attempts + 1 >= $3 * (o.replays + 1) then clock_timestamp() end,
                  next_attempt_at = clock_timestamp() + make_interval(secs => least($4, 2 ^ (o.attempts % $3)))
             from unnest($1::bigint[], $2::text[]) f(id, error) where o.id = f.id
           returning o.id, o.topic, o.attempts, o.failed_at, o.last_error`,
          [failed.map((f) => f.id), failed.map((f) => String((f.err as any)?.message ?? f.err).slice(0, 500)), MAX_ATTEMPTS, MAX_WAIT_S]);
        for (const r of marked.rows) if (r.failed_at) logger.error({ id: r.id, type: r.topic, attempts: r.attempts, err: r.last_error }, 'outbox event failed for good; it waits for an administrator');
        return false;
      }).catch((err) => { logger.warn({ err: err.message }, 'outbox drain failed'); return false; });
      if (full) again = true;
    } while (again && Date.now() >= pausedUntil);
  } finally {
    draining = false;
  }
}

export type OutboxRow = { id: number; payload: Ev };

/** Publish rows in parallel across orders and in sequence within one; a failure holds back only that order's later events. */
export async function publishBatch(rows: OutboxRow[], handle: (e: Ev, id: number) => Promise<void>) {
  const groups = new Map<string, OutboxRow[]>();
  for (const row of rows) {
    const key = row.payload.order_id ?? row.payload.rider_id ?? String(row.id);
    const g = groups.get(key);
    if (g) g.push(row); else groups.set(key, [row]);
  }
  const done: number[] = [];
  const failed: Array<{ id: number; err: unknown }> = [];
  const todo = [...groups.values()];
  await Promise.all(Array.from({ length: Math.min(PARALLEL_GROUPS, todo.length) }, async () => {
    for (let g = todo.shift(); g; g = todo.shift()) {
      for (const row of g) {
        try {
          await handle(row.payload, row.id);
          done.push(row.id);
        } catch (err) {
          logger.warn({ err, id: row.id, type: row.payload.type }, 'outbox publish failed');
          failed.push({ id: row.id, err });
          break;
        }
      }
    }
  }));
  return { done, failed };
}

/** Drain as soon as someone commits an event. Resubscribes by itself after a Redis restart; the poll covers the gap. */
export async function listenOutbox() {
  const sub = createRedis('outbox-wake', { subscriber: true });
  let scheduled = false;
  sub.on('message', () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; void drainOutbox(); });
  });
  await sub.subscribe(OUTBOX_WAKE).catch((err) => logger.warn({ err: err.message }, 'outbox wake-up unavailable; polling'));
  return () => sub.disconnect();
}

export const relayPollMs = () => (config.NODE_ENV === 'test' ? 100 : 500);
