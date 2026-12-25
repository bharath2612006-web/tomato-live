import { pool } from '../../db/pool';
import { notFound } from '../../lib/errors';
import { loadOrder } from '../orders/serialize';
import { pathThrough } from '../../lib/routing';
import { config } from '../../config';
import { fixSql, freshSql, positionTimeSql } from '../dispatch/eligibility';
import { activeOrdersFor, etaForOrder, orderSeqSql, publishToOrder } from './live';

/** Everything is read in one database snapshot, so `seq` says exactly which events the result already includes. */
async function read(orderId: string) {
  const tx = await pool.connect();
  try {
    await tx.query('begin isolation level repeatable read read only');
    const order = await loadOrder(tx, orderId);
    if (!order) throw notFound('Order');
    const row = (await tx.query(
      `select o.id, o.status, o.accepted_at, rs.prep_minutes, ${orderSeqSql} seq,
              ST_Y(o.pickup_location::geometry) plat, ST_X(o.pickup_location::geometry) plng,
              ST_Y(o.dropoff_location::geometry) dlat, ST_X(o.dropoff_location::geometry) dlng
         from orders o join restaurants rs on rs.id=o.restaurant_id where o.id=$1`, [orderId])).rows[0];
    const moving = !!order.rider_id && (order.status === 'READY' || order.status === 'PICKED_UP');
    const l = moving ? (await tx.query(`select ST_Y(location::geometry) lat, ST_X(location::geometry) lng, heading, recorded_at, ${fixSql('l')} fix,
        ${positionTimeSql('l')} last_seen, ${freshSql('l', '$2')} online from rider_locations l where rider_id=$1`, [order.rider_id, config.RIDER_OFFLINE_AFTER_SECONDS])).rows[0] : undefined;
    const co = moving ? await activeOrdersFor(order.rider_id, tx) : [];
    const timeline = (await tx.query(`select from_status, to_status, actor_role, created_at from order_status_history where order_id=$1 order by id`, [orderId])).rows;
    return { order, row, l, co, timeline };
  } finally {
    // Nothing was written; a connection that cannot even end its transaction is thrown away.
    await tx.query('rollback').then(() => tx.release(), () => tx.release(true));
  }
}

export async function trackingSnapshot(orderId: string) { return (await versionedSnapshot(orderId)).data; }

export async function versionedSnapshot(orderId: string) {
  const { order, row, l, co, timeline } = await read(orderId);
  const rider = l ? { rider_id: order.rider_id, name: order.rider?.name, lat: l.lat, lng: l.lng, heading: l.heading, last_seen: l.last_seen, recorded_at: l.recorded_at, online: l.online } : null;
  const eta = await etaForOrder(row, rider ? { lat: rider.lat, lng: rider.lng, last_seen: rider.last_seen } : null, co);
  // The customer's own path only: rider -> kitchen -> them. On a batched trip the rider may also stop
  // elsewhere; that stop is never part of this response (it belongs to another customer).
  const active = ['ACCEPTED', 'READY', 'PICKED_UP'].includes(order.status);
  const route = active ? await pathThrough([
    ...(rider ? [{ lat: rider.lat, lng: rider.lng }] : []),
    ...(order.status === 'PICKED_UP' ? [] : [{ lat: row.plat, lng: row.plng }]),
    { lat: row.dlat, lng: row.dlng },
  ]) : null;
  // Never expose movement after the order is finished.
  return { seq: row.seq as number, fix: (l?.fix ?? 0) as number, status: order.status as string, data: { order, rider_location: rider, eta, route, timeline } };
}

/**
 * Push a fresh ETA after a stage change (paid, accepted, ready, assigned, picked up) or when the rider's position
 * has become too old. Rider pings also publish ETAs, but without this a customer would keep the previous
 * estimate until the next ping, which may never come.
 */
export async function publishOrderEta(orderId: string, isStale: () => boolean = () => false) {
  const snap = await versionedSnapshot(orderId);
  if (snap.status === 'DELIVERED' || snap.status === 'CANCELLED' || isStale()) return;
  const from = { order_seq: snap.seq, fix: snap.fix };
  await publishToOrder(orderId, { ...from, event: 'eta_updated', data: snap.data.eta });
  await publishToOrder(orderId, { ...from, event: 'route_updated', data: { order_id: orderId, route: snap.data.route } });
}
