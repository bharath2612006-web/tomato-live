import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { Queue } from 'bullmq';
import { pool, one } from '../../db/pool';
import { config } from '../../config';
import { doc, idParams, parse } from '../../lib/http';
import { notFound } from '../../lib/errors';
import { registry } from '../../lib/metrics';
import { bullConnection, QUEUE } from '../../lib/queues';
import { authenticate, requireRole } from '../auth/auth';
import { cachedZones } from '../dispatch/surge';
import { classifyActive, classifyOrder } from '../support/data';
import { riderProfile } from '../riders/service';
import { loadOrder } from '../orders/serialize';
import { simplify } from '../../lib/routing';
import { runInvariants } from './invariants';
import { workerHeartbeat } from './health';

const SLA_MIN = 45;
const admin = [authenticate, requireRole('ADMIN')];
const Scope = z.object({ scope: z.enum(['all', 'real', 'eval', 'sim']).default('all') });

/** SQL predicate on users.tag for the customer of an order (lets the dashboard hide test data). */
const scopeSql = (scope: string, alias = 'o') =>
  scope === 'all' ? 'true'
  : scope === 'real' ? `exists (select 1 from users u where u.id=${alias}.customer_id and (u.tag is null or u.tag='demo'))`
  : scope === 'eval' ? `exists (select 1 from users u where u.id=${alias}.customer_id and u.tag='eval')`
  : `exists (select 1 from users u where u.id=${alias}.customer_id and u.tag like 'sim:%')`;

export async function opsRoutes(app: FastifyInstance) {
  app.get('/api/ops/overview', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Live operational metrics', querystring: Scope }) }, async (req) => {
    const { scope } = parse(Scope, req.query);
    const s = scopeSql(scope);
    const off = config.RIDER_OFFLINE_AFTER_SECONDS;
    const [o, r, d] = await Promise.all([
      one(`select
          count(*) filter (where status not in ('DELIVERED','CANCELLED')) active_orders,
          count(*) filter (where status='READY' and rider_id is null) unassigned_orders,
          count(*) filter (where status='PLACED' and payment_status<>'PAID') awaiting_payment,
          count(*) filter (where created_at > now() - interval '1 hour') orders_last_hour,
          count(*) filter (where status='DELIVERED' and delivered_at > now() - interval '24 hours') delivered_24h,
          count(*) filter (where status='CANCELLED' and cancelled_at > now() - interval '24 hours') cancelled_24h,
          count(*) filter (where status='DELIVERED' and delivered_at > now() - interval '24 hours' and delivered_at - created_at <= make_interval(mins => $1)) on_time_24h,
          count(*) filter (where payment_status in ('PAID','REFUNDED') and created_at > now() - interval '24 hours') paid_24h,
          count(*) filter (where payment_status='FAILED' and created_at > now() - interval '24 hours') failed_24h,
          avg(extract(epoch from assigned_at - ready_at)) filter (where assigned_at > now() - interval '30 minutes') avg_assign_s,
          percentile_cont(0.95) within group (order by extract(epoch from assigned_at - ready_at)) filter (where assigned_at > now() - interval '30 minutes') p95_assign_s,
          avg(extract(epoch from delivered_at - created_at)/60) filter (where delivered_at > now() - interval '2 hours') avg_delivery_min
        from orders o where ${s}`, [SLA_MIN]),
      one(`select
          count(*) filter (where r.status='ONLINE' and l.last_seen > clock_timestamp() - make_interval(secs => $1) and r.load < r.capacity) available,
          count(*) filter (where l.last_seen > clock_timestamp() - make_interval(secs => $1) and r.load > 0) busy,
          count(*) filter (where l.last_seen is null or l.last_seen <= clock_timestamp() - make_interval(secs => $1) or r.status='OFFLINE') offline,
          count(*) total, coalesce(sum(r.load) filter (where l.last_seen > clock_timestamp() - make_interval(secs => $1) and r.status='ONLINE'),0) used_slots, coalesce(sum(r.capacity) filter (where l.last_seen > clock_timestamp() - make_interval(secs => $1) and r.status='ONLINE'),0) online_slots
        from riders r left join rider_locations l on l.rider_id=r.id`, [off]),
      one(`select count(*) filter (where status='PENDING') pending_offers,
                  count(*) filter (where status='EXPIRED' and responded_at > now() - interval '1 hour') expired_1h,
                  count(*) filter (where status='ACCEPTED' and responded_at > now() - interval '1 hour') accepted_1h
             from dispatch_offers`),
    ]);
    const rate = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
    return {
      scope,
      orders: { active: o.active_orders, unassigned: o.unassigned_orders, awaiting_payment: o.awaiting_payment, last_hour: o.orders_last_hour, delivered_24h: o.delivered_24h, cancelled_24h: o.cancelled_24h },
      riders: { available: r.available, busy: r.busy, offline: r.offline, total: r.total, utilization_pct: rate(r.used_slots, r.online_slots) },
      dispatch: { pending_offers: d.pending_offers, expired_1h: d.expired_1h, accepted_1h: d.accepted_1h, avg_assignment_s: o.avg_assign_s == null ? null : Math.round(o.avg_assign_s * 10) / 10, p95_assignment_s: o.p95_assign_s == null ? null : Math.round(o.p95_assign_s * 10) / 10 },
      rates: {
        on_time_pct: rate(o.on_time_24h, o.delivered_24h), sla_minutes: SLA_MIN,
        payment_success_pct: rate(o.paid_24h, o.paid_24h + o.failed_24h),
        completion_pct: rate(o.delivered_24h, o.delivered_24h + o.cancelled_24h),
      },
      avg_delivery_min: o.avg_delivery_min == null ? null : Math.round(o.avg_delivery_min * 10) / 10,
      generated_at: new Date().toISOString(),
    };
  });

  app.get('/api/ops/map', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Riders, restaurants, active orders and routes for the map', querystring: Scope }) }, async (req) => {
    const { scope } = parse(Scope, req.query);
    const tagFilter = scope === 'all' ? 'true' : scope === 'real' ? "(u.tag is null or u.tag='demo')" : scope === 'eval' ? "u.tag='eval'" : "u.tag like 'sim:%'";
    const off = config.RIDER_OFFLINE_AFTER_SECONDS;
    const [riders, restaurants, orders, routes] = await Promise.all([
      pool.query(`select r.id, u.name, r.capacity, r.load, r.status availability, ST_Y(l.location::geometry) lat, ST_X(l.location::geometry) lng, l.heading, l.last_seen,
                    (r.status='ONLINE' and l.last_seen > clock_timestamp() - make_interval(secs => $1)) online
                    from riders r join users u on u.id=r.id join rider_locations l on l.rider_id=r.id where ${tagFilter} and l.last_seen > now() - interval '30 minutes'`, [off]),
      pool.query(`select r.id, r.name, r.cuisine, ST_Y(r.location::geometry) lat, ST_X(r.location::geometry) lng from restaurants r join users u on u.id=r.id where ${tagFilter} limit 500`),
      pool.query(`select o.id, o.status, o.payment_status, o.rider_id, o.restaurant_id, o.total, o.created_at, o.ready_at, rs.name restaurant_name,
                    ST_Y(o.pickup_location::geometry) pickup_lat, ST_X(o.pickup_location::geometry) pickup_lng,
                    ST_Y(o.dropoff_location::geometry) dropoff_lat, ST_X(o.dropoff_location::geometry) dropoff_lng,
                    exists (select 1 from dispatch_offers d where d.order_id=o.id and d.status='PENDING') offer_pending
                    from orders o join restaurants rs on rs.id=o.restaurant_id where o.status not in ('DELIVERED','CANCELLED') and ${scopeSql(scope)} order by o.created_at desc limit 1000`),
      pool.query(`select rider_id, stops, total_distance_m, batched, extra_distance_m, basis, geometry from rider_routes`),
    ]);
    return { riders: riders.rows, restaurants: restaurants.rows, orders: orders.rows, routes: routes.rows.map((r) => ({ ...r, geometry: r.geometry ? simplify(r.geometry, 8) : null })), zones: await cachedZones() };
  });

  app.get('/api/ops/events', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Recent domain events (outbox log)', querystring: z.object({ limit: z.coerce.number().optional() }) }) }, async (req) => {
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    const r = await pool.query(`select id, topic, payload, created_at from outbox order by id desc limit $1`, [q.limit]);
    return { events: r.rows };
  });

  app.get('/api/ops/zones', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Surge zones: demand/supply per H3 cell with explanations' }) }, async () => ({ zones: await cachedZones() }));

  app.get('/api/ops/delays', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Delay classification for all active orders' }) }, async () => {
    const list = await classifyActive();
    const counts: Record<string, number> = {};
    for (const d of list) counts[d!.category] = (counts[d!.category] ?? 0) + 1;
    return { counts, orders: list };
  });

  app.get('/api/ops/orders/:id/delay', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Classify one order', params: idParams }) }, async (req) => {
    const { id } = parse(idParams, req.params);
    const r = await classifyOrder(id, true);
    if (!r) throw notFound('Order');
    return r;
  });

  app.get('/api/ops/orders/:id', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Order with offers and dispatch audit trail', params: idParams }) }, async (req) => {
    const { id } = parse(idParams, req.params);
    const order = await loadOrder(pool, id);
    if (!order) throw notFound('Order');
    const [offers, events, history] = await Promise.all([
      pool.query(`select d.id, d.rider_id, u.name rider_name, d.status, d.distance_m, d.is_batch, d.decision, d.created_at, d.expires_at, d.responded_at from dispatch_offers d join users u on u.id=d.rider_id where order_id=$1 order by created_at`, [id]),
      pool.query(`select type, rider_id, offer_id, details, created_at from dispatch_events where order_id=$1 order by id`, [id]),
      pool.query(`select from_status, to_status, actor_role, reason, created_at from order_status_history where order_id=$1 order by id`, [id]),
    ]);
    return { order, offers: offers.rows, dispatch_events: events.rows, history: history.rows, delay: await classifyOrder(id) };
  });

  app.get('/api/ops/riders/:id', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Rider detail', params: idParams }) }, async (req) => {
    const { id } = parse(idParams, req.params);
    return riderProfile(id);
  });

  app.get('/api/ops/invariants', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Run correctness invariant queries (all must be zero)' }) }, async () => runInvariants());

  app.get('/api/ops/system', { preHandler: admin, schema: doc({ tags: ['Operations'], summary: 'Queue, worker and pipeline health' }) }, async () => {
    const queues: Record<string, unknown> = {};
    for (const name of [QUEUE.dispatch, QUEUE.expiry, QUEUE.sim]) {
      const q = new Queue(name, { connection: bullConnection() });
      queues[name] = await q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed').catch(() => null);
      const failed = await q.getFailed(0, 4).catch(() => []);
      (queues[name] as any).recent_failures = failed.map((j) => ({ id: j.id, name: j.name, reason: j.failedReason?.slice(0, 200), attempts: j.attemptsMade }));
    }
    const [outbox, rejections, metrics] = await Promise.all([
      one(`select count(*) filter (where published_at is null) backlog, max(extract(epoch from now() - created_at)) filter (where published_at is null) oldest_s from outbox`),
      pool.query(`select reason, count(*) n, max(created_at) last_at from payment_rejections where created_at > now() - interval '24 hours' group by reason order by n desc`),
      registry.getMetricsAsJSON(),
    ]);
    const pick = (name: string) => metrics.find((m) => m.name === name);
    const sum = (name: string) => (pick(name)?.values ?? []).reduce((s: number, v: any) => s + (v.labels?.le === undefined ? Number(v.value) : 0), 0);
    const http = pick('tomato_http_request_duration_seconds');
    const reqCount = (http?.values ?? []).filter((v: any) => v.metricName?.endsWith('_count')).reduce((s: number, v: any) => s + Number(v.value), 0);
    const reqSum = (http?.values ?? []).filter((v: any) => v.metricName?.endsWith('_sum')).reduce((s: number, v: any) => s + Number(v.value), 0);
    return {
      worker: await workerHeartbeat(),
      queues,
      outbox: { backlog: outbox.backlog, oldest_unpublished_s: outbox.oldest_s == null ? null : Math.round(outbox.oldest_s) },
      payment_rejections_24h: rejections.rows,
      api_process: {
        requests: reqCount, avg_latency_ms: reqCount ? Math.round((reqSum / reqCount) * 10000) / 10 : null,
        location_pings: sum('tomato_location_pings_total'),
        sse_connections: (pick('tomato_sse_connections')?.values ?? []).reduce((s: number, v: any) => s + Number(v.value), 0),
        rate_limited: sum('tomato_rate_limited_total'),
        note: 'Counters are per API process since start.',
      },
    };
  });
}
