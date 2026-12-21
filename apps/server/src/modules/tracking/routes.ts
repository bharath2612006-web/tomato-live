import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, one } from '../../db/pool';
import { redis } from '../../lib/redis';
import { notFound } from '../../lib/errors';
import { doc, idParams, parse } from '../../lib/http';
import { actorOf, authenticate, requireRole } from '../auth/auth';
import { assertCanView } from '../orders/service';
import { loadOrder } from '../orders/serialize';
import { getHub } from './hub';
import { openSse } from './sse';
import { CH, activeOrdersFor, etaForOrder, orderStreamKey, type Wire } from './live';
import { config } from '../../config';

const TERMINAL = new Set(['order_delivered', 'order_cancelled']);

export async function trackingSnapshot(orderId: string) {
  const order = await loadOrder(pool, orderId);
  if (!order) throw notFound('Order');
  const row = await one(
    `select o.id, o.status, o.accepted_at, rs.prep_minutes,
            ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
            ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
       from orders o join restaurants rs on rs.id=o.restaurant_id where o.id=$1`, [orderId]);
  let rider: any = null;
  const moving = order.rider_id && (order.status === 'READY' || order.status === 'PICKED_UP');
  if (moving) {
    const l = await one(`select ST_Y(location::geometry) lat, ST_X(location::geometry) lng, heading, last_seen, recorded_at,
        (last_seen > clock_timestamp() - make_interval(secs => $2)) online from rider_locations where rider_id=$1`, [order.rider_id, config.RIDER_OFFLINE_AFTER_SECONDS]);
    if (l) rider = { rider_id: order.rider_id, name: order.rider?.name, lat: l.lat, lng: l.lng, heading: l.heading, last_seen: l.last_seen, recorded_at: l.recorded_at, online: l.online };
  }
  const co = moving ? await activeOrdersFor(order.rider_id!) : [];
  const eta = await etaForOrder(row, rider ? { lat: rider.lat, lng: rider.lng, last_seen: rider.last_seen } : null, co);
  const timeline = (await pool.query(`select from_status, to_status, actor_role, created_at from order_status_history where order_id=$1 order by id`, [orderId])).rows;
  // Never expose movement after the order is finished.
  return { order, rider_location: moving ? rider : null, eta, timeline };
}

export async function trackingRoutes(app: FastifyInstance) {
  app.get('/api/orders/:id/track', {
    preHandler: authenticate,
    schema: doc({
      tags: ['Tracking'], summary: 'Live order tracking (Server-Sent Events)', params: idParams,
      description: 'Authenticate with `Authorization: Bearer <token>` (browsers use fetch-based SSE). Events: `snapshot`, `order_status`, `rider_assigned`, `rider_location`, `eta_updated`, `order_delivered`, `order_cancelled`, `heartbeat`. Status events carry `id:`; reconnect with `Last-Event-ID` to replay missed status events (snapshot is always re-sent). The stream ends after delivery/cancellation.',
    }),
  }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    await assertCanView(actorOf(req), id);
    const lastId = (req.headers['last-event-id'] as string | undefined) ?? (req.query as any)?.last_event_id;

    const sse = openSse(req, reply, 'order');
    const buffer: Wire[] = [];
    let ready = false;
    let finished = false;
    const deliver = (w: Wire) => {
      if (finished && (w.event === 'rider_location' || w.event === 'eta_updated')) return;
      sse.send(w.event, w.data, w.id);
      if (TERMINAL.has(w.event)) { finished = true; setTimeout(sse.close, 500); }
    };
    // Subscribe BEFORE reading the snapshot so nothing falls in the gap.
    const unsub = await getHub().subscribe(CH.order(id), (msg) => {
      const w = JSON.parse(msg) as Wire;
      if (ready) deliver(w); else buffer.push(w);
    });
    sse.onClose(() => { unsub(); });

    try {
      const snap = await trackingSnapshot(id);
      sse.send('snapshot', snap);
      if (lastId) {
        const missed = await redis.xrange(orderStreamKey(id), `(${lastId}`, '+').catch(() => []);
        for (const [sid, fields] of missed) {
          const f = Object.fromEntries(fields.reduce<string[][]>((acc, v, i) => (i % 2 ? acc : [...acc, [v, fields[i + 1]!]]), []));
          deliver({ id: sid, event: f.event!, data: JSON.parse(f.data!) });
        }
      }
      ready = true;
      for (const w of buffer.splice(0)) deliver(w);
      if (snap.order.status === 'DELIVERED' || snap.order.status === 'CANCELLED') { finished = true; setTimeout(sse.close, 500); }
    } catch (err) {
      sse.send('error', { message: 'snapshot failed' });
      sse.close();
    }
  });

  app.get('/api/orders/:id/tracking', {
    preHandler: authenticate,
    schema: doc({ tags: ['Tracking'], summary: 'Tracking snapshot (JSON, non-streaming)', params: idParams }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    await assertCanView(actorOf(req), id);
    return trackingSnapshot(id);
  });

  app.get('/api/events/stream', {
    preHandler: authenticate,
    schema: doc({ tags: ['Tracking'], summary: 'Personal event stream (SSE): your orders / offers / kitchen tickets' }),
  }, async (req, reply) => {
    const a = actorOf(req);
    const sse = openSse(req, reply, 'user');
    const unsub = await getHub().subscribe(CH.user(a.id), (msg) => { const w = JSON.parse(msg) as Wire; sse.send(w.event, w.data, w.id); });
    sse.onClose(() => { unsub(); });
    sse.send('ready', { actor: a });
  });

  app.get('/api/ops/stream', {
    preHandler: [authenticate, requireRole('ADMIN')],
    schema: doc({ tags: ['Operations'], summary: 'Operations firehose (SSE): all domain events + rider locations', querystring: z.object({ locations: z.string().optional() }) }),
  }, async (req, reply) => {
    const withLoc = (req.query as any)?.locations !== 'false';
    const sse = openSse(req, reply, 'ops');
    const fwd = (msg: string) => { const w = JSON.parse(msg) as Wire; sse.send(w.event, w.data, w.id); };
    const u1 = await getHub().subscribe(CH.ops, fwd);
    const u2 = withLoc ? await getHub().subscribe(CH.opsLoc, fwd) : async () => undefined;
    sse.onClose(() => { u1(); u2(); });
    sse.send('ready', { at: new Date().toISOString() });
  });
}
