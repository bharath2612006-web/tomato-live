import { pool, one } from '../../db/pool';
import { config } from '../../config';
import { positionTimeSql } from '../dispatch/eligibility';
import { classifyDelay } from './delays';

/** Load everything delay classification needs for one order, from real rows. */
export async function delayInputs(orderId: string) {
  const o = await one(
    `select o.id, o.status, o.payment_status, o.created_at, o.paid_at, o.accepted_at, o.ready_at, o.assigned_at,
            o.picked_up_at, o.delivered_at, rs.prep_minutes, ST_Distance(o.pickup_location, o.dropoff_location)::int trip_m,
            ${positionTimeSql('l')} rider_last_seen,
            (select count(*) from dispatch_offers d where d.order_id=o.id and d.status='EXPIRED') offers_expired,
            (select count(*) from dispatch_offers d where d.order_id=o.id and d.status='REJECTED') offers_rejected,
            (select count(*) from dispatch_events e where e.order_id=o.id and e.type='no_rider') no_rider_events
       from orders o join restaurants rs on rs.id=o.restaurant_id left join rider_locations l on l.rider_id=o.rider_id
      where o.id=$1`, [orderId]);
  return o;
}

export async function classifyOrder(orderId: string, persist = false) {
  const o = await delayInputs(orderId);
  if (!o) return null;
  const res = classifyDelay(o);
  if (persist) {
    await pool.query(
      `insert into delay_classifications(order_id, category, confidence, evidence) values ($1,$2,$3,$4)
       on conflict (order_id) do update set category=excluded.category, confidence=excluded.confidence, evidence=excluded.evidence, classified_at=now()`,
      [orderId, res.category, res.confidence, JSON.stringify(res)],
    );
  }
  return { order_id: orderId, status: o.status, ...res };
}

export async function classifyActive(limit = 300) {
  const ids = (await pool.query(`select id from orders where status not in ('DELIVERED','CANCELLED') order by created_at limit $1`, [limit])).rows;
  const out = [];
  for (const { id } of ids) out.push(await classifyOrder(id, true));
  return out.filter(Boolean);
}

export const riderOfflineSeconds = () => config.RIDER_OFFLINE_AFTER_SECONDS;
