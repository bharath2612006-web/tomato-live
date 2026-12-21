import { pool } from '../../db/pool';

export async function orderTimeline(orderId: string, opts: { includeDispatch: boolean }) {
  const history = (await pool.query(
    `select from_status, to_status, actor_role, reason, created_at from order_status_history where order_id=$1 order by id`, [orderId],
  )).rows;
  const dispatch = opts.includeDispatch
    ? (await pool.query(`select type, rider_id, offer_id, details, created_at from dispatch_events where order_id=$1 order by id`, [orderId])).rows
    : [];
  return { order_id: orderId, history, dispatch };
}
