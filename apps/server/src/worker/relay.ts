import { pool, withTx } from '../db/pool';
import { redis } from '../lib/redis';
import { logger } from '../lib/logger';
import { config } from '../config';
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

async function publish(e: Ev) {
  const w = wireName(e);
  const data = { order_id: e.order_id, rider_id: e.rider_id, at: e.at, ...(e.data ?? {}) };
  if (e.order_id && w.order) {
    // Durable, replayable per-order stream (Last-Event-ID), then live fan-out.
    const key = orderStreamKey(e.order_id);
    const id = await redis.xadd(key, 'MAXLEN', '~', '200', '*', 'event', w.order, 'data', JSON.stringify(data));
    await redis.expire(key, 24 * 3600);
    await redis.publish(CH.order(e.order_id), JSON.stringify({ id, event: w.order, data }));
    // Stage changed: give the customer a fresh ETA now (best effort; pings refresh it too).
    if (STAGE_EVENTS.has(e.type)) await publishOrderEta(e.order_id).catch((err) => logger.warn({ err: err.message, order_id: e.order_id }, 'eta publish failed'));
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
      if (e.rider_id) await recomputeRoute(e.rider_id, e.type === 'order.assigned');
      break;
  }
}

let draining = false;
let again = false;

/**
 * Drain the outbox: lock a batch with SKIP LOCKED (safe with several workers),
 * publish, mark published. Delivery is at-least-once: a crash between publish
 * and commit re-publishes, and every consumer is idempotent.
 */
export async function drainOutbox() {
  if (draining) { again = true; return; }
  draining = true;
  try {
    do {
      again = false;
      const n = await withTx(async (tx) => {
        const r = await tx.query(`select id, payload, attempts from outbox where published_at is null order by id limit 200 for update skip locked`);
        const done: number[] = [];
        for (const row of r.rows) {
          const e = row.payload as Ev;
          try {
            await publish(e);
            await react(e);
            done.push(row.id);
          } catch (err) {
            // Retry on the next drain; after 10 attempts park it (visible in ops via attempts).
            logger.warn({ err, id: row.id, type: e.type, attempts: row.attempts + 1 }, 'outbox publish failed');
            await tx.query(`update outbox set attempts = attempts + 1, published_at = case when attempts + 1 >= 10 then clock_timestamp() end where id=$1`, [row.id]);
          }
        }
        if (done.length) await tx.query(`update outbox set published_at = clock_timestamp() where id = any($1::bigint[])`, [done]);
        return done.length === r.rows.length ? r.rows.length : 0;
      }).catch((err) => { logger.warn({ err: err.message }, 'outbox drain failed'); return 0; });
      if (n === 200) again = true;
    } while (again);
  } finally {
    draining = false;
  }
}

export async function listenOutbox() {
  const client = await pool.connect();
  await client.query('LISTEN outbox');
  let scheduled = false;
  client.on('notification', () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; void drainOutbox(); });
  });
  client.on('error', (err) => logger.error({ err }, 'listen client error'));
  return () => { client.query('UNLISTEN *').catch(() => undefined).finally(() => client.release()); };
}

export const relayPollMs = () => (config.NODE_ENV === 'test' ? 100 : 500);
