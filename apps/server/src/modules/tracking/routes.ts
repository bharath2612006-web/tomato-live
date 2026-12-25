import type { FastifyInstance } from 'fastify';
import { limited } from '../../lib/ratelimit';
import { z } from 'zod';
import { redis } from '../../lib/redis';
import { logger } from '../../lib/logger';
import { doc, idParams, parse } from '../../lib/http';
import { actorOf, authenticate, requireRole } from '../auth/auth';
import { assertCanView } from '../orders/service';
import { listen } from './hub';
import { openSse } from './sse';
import { CH, orderStreamKey } from './live';
import { OrderFeed, type Wire } from './order-feed';
import { trackingSnapshot, versionedSnapshot } from './snapshot';
export { trackingSnapshot };

const MAX_WAITING = 200;
const STREAM = { 200: { description: 'A stream that stays open', type: 'text/event-stream' } };

/** Ids are outbox ids. Anything else (also one from before they were) means: start from a plain snapshot. */
const eventId = (raw: unknown) => (typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined);

/** Status events after `lastSeen` that are still in the order's stream; if some have expired, the snapshot covers them. */
async function missedEvents(orderId: string, lastSeen: number): Promise<Wire[]> {
  const rows = await redis.xrange(orderStreamKey(orderId), '-', '+').catch(() => []);
  return rows.map(([, [, event, , data, , seq]]) => ({ seq: Number(seq), event: event!, data: JSON.parse(data!) }))
    .filter((w) => w.seq > lastSeen).sort((a, b) => a.seq - b.seq);
}

export async function trackingRoutes(app: FastifyInstance) {
  app.get('/api/orders/:id/track', {
    preHandler: [authenticate, limited('streams')],
    schema: doc({
      tags: ['Tracking'], summary: 'Live order tracking (Server-Sent Events)', params: idParams,
      headers: z.object({ 'last-event-id': z.string().optional().describe('The last `id:` you received') }),
      description: 'Authenticate with `Authorization: Bearer <token>` (browsers use fetch-based SSE). Events: `snapshot`, `order_status`, `rider_assigned`, `rider_unassigned`, `rider_location`, `eta_updated`, `order_delivered`, `order_cancelled`, `heartbeat`. The snapshot and status events carry `id:`. Reconnect with `Last-Event-ID` to get the status events you missed, followed by a new snapshot; every event is sent once and in order. `eta_updated` has `eta_minutes: null` when the rider has been silent for too long. The stream ends after `order_delivered` or `order_cancelled`.',
      response: { 200: { description: 'A stream that stays open', type: 'text/event-stream', example: 'id: 412\nevent: order_status\ndata: {"order_id":"…","status":"READY"}\n\nevent: eta_updated\ndata: {"eta_minutes":14,"stage":"to_restaurant"}\n\n' } },
      errors: { 429: '`TOO_MANY_STREAMS`: this account has too many open', 503: '`OVERLOADED`: the server has too many open; wait `Retry-After` seconds' },
    }),
  }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    await assertCanView(actorOf(req), id);
    const resumeFrom = eventId(req.headers['last-event-id'] ?? (req.query as any)?.last_event_id);

    const sse = openSse(req, reply, 'order');
    const feed = new OrderFeed((w) => {
      sse.send(w.event, w.data, w.id);
      if (feed.finished) setTimeout(sse.close, 500);
    });
    let waiting: Wire[] | null = []; // what arrives while a snapshot is being read
    let again = false;
    const sync = async (lastSeen?: number) => {
      try {
        do {
          again = false;
          const snap = await versionedSnapshot(id);
          const missed = lastSeen == null ? [] : await missedEvents(id, lastSeen);
          const live = waiting!;
          waiting = [];
          feed.start(snap, missed, live, lastSeen);
          lastSeen = undefined;
        } while (again && !sse.closed());
        waiting = null;
      } catch (err) {
        logger.warn({ err, order_id: id }, 'tracking snapshot failed');
        sse.send('error', { message: 'snapshot failed' });
        sse.close();
      }
    };
    // Lost the connection to Redis: read the state again. Spread out, because every open stream does this at once.
    const catchUp = () => {
      const t = setTimeout(() => { if (waiting) again = true; else { waiting = []; void sync(); } }, Math.random() * 1000);
      sse.onClose(() => clearTimeout(t));
    };
    // Subscribe BEFORE reading the snapshot so nothing falls in the gap.
    const listening = await listen(sse, CH.order(id), (msg) => {
      const w = JSON.parse(msg) as Wire;
      if (!waiting) return feed.push(w);
      waiting.push(w);
      if (waiting.length <= MAX_WAITING) return;
      waiting = waiting.filter((x) => x.seq != null); // positions and ETAs: the snapshot has newer ones
      if (waiting.length > MAX_WAITING) sse.close();
    }, catchUp);
    if (listening) await sync(resumeFrom);
  });

  app.get('/api/orders/:id/tracking', {
    preHandler: [authenticate, limited('orderReads')],
    schema: doc({ tags: ['Tracking'], summary: 'Tracking snapshot (JSON, non-streaming)', params: idParams }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    await assertCanView(actorOf(req), id);
    return trackingSnapshot(id);
  });

  app.get('/api/events/stream', {
    preHandler: [authenticate, limited('streams')],
    schema: doc({ tags: ['Tracking'], summary: 'Personal event stream (SSE): your orders / offers / kitchen tickets', response: STREAM }),
  }, async (req, reply) => {
    const a = actorOf(req);
    const sse = openSse(req, reply, 'user');
    const ready = () => sse.send('ready', { actor: a }); // sent again if messages may have been missed
    if (await listen(sse, CH.user(a.id), (msg) => { const w = JSON.parse(msg) as Wire; sse.send(w.event, w.data, w.id); }, ready)) ready();
  });

  app.get('/api/ops/stream', {
    preHandler: [authenticate, requireRole('ADMIN'), limited('streams')],
    schema: doc({ tags: ['Operations'], summary: 'Operations firehose (SSE): all domain events + rider locations', querystring: z.object({ locations: z.string().optional() }), response: STREAM }),
  }, async (req, reply) => {
    const withLoc = (req.query as any)?.locations !== 'false';
    const sse = openSse(req, reply, 'ops');
    const fwd = (msg: string) => { const w = JSON.parse(msg) as Wire; sse.send(w.event, w.data, w.id); };
    const ready = () => sse.send('ready', { at: new Date().toISOString() });
    if (await listen(sse, CH.ops, fwd, ready) && (!withLoc || await listen(sse, CH.opsLoc, fwd))) ready();
  });
}
