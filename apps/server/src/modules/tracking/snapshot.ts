import { pool, one } from '../../db/pool';
import { redis } from '../../lib/redis';
import { notFound } from '../../lib/errors';
import { loadOrder } from '../orders/serialize';
import { pathThrough } from '../../lib/routing';
import { config } from '../../config';
import { CH, activeOrdersFor, etaForOrder } from './live';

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
  // The customer's own path only: rider -> kitchen -> them. On a batched trip the rider may also stop
  // elsewhere; that stop is never part of this response (it belongs to another customer).
  const active = ['ACCEPTED', 'READY', 'PICKED_UP'].includes(order.status);
  const route = active ? await pathThrough([
    ...(rider ? [{ lat: rider.lat, lng: rider.lng }] : []),
    ...(order.status === 'PICKED_UP' ? [] : [{ lat: row.plat, lng: row.plng }]),
    { lat: row.dlat, lng: row.dlng },
  ]) : null;
  // Never expose movement after the order is finished.
  return { order, rider_location: moving ? rider : null, eta, route, timeline };
}

/**
 * Push a fresh ETA after a stage change (paid, accepted, ready, assigned, picked up).
 * Rider pings also publish ETAs, but without this a customer would keep the previous
 * stage's estimate until the next ping, or indefinitely before a rider is assigned.
 */
export async function publishOrderEta(orderId: string, isStale: () => boolean = () => false) {
  const snap = await trackingSnapshot(orderId);
  if (snap.order.status === 'DELIVERED' || snap.order.status === 'CANCELLED' || isStale()) return;
  await redis.publish(CH.order(orderId), JSON.stringify({ event: 'eta_updated', data: snap.eta }));
  await redis.publish(CH.order(orderId), JSON.stringify({ event: 'route_updated', data: { order_id: orderId, route: snap.route } }));
}
