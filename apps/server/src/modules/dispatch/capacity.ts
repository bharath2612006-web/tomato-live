import type { Tx } from '../../db/pool';
import { emit } from '../../lib/outbox';

/**
 * Capacity bookkeeping. Every function changes a row's status with a guarded
 * `WHERE status = <expected>` and only touches riders.load when that update
 * actually returned a row, so a slot is released EXACTLY once (INVARIANT 6)
 * no matter how many workers/requests race on the same offer or assignment.
 * Callers must already hold the order row lock (lock order: order -> offer/assignment -> rider).
 */
export async function closePendingOffers(tx: Tx, orderId: string, to: 'EXPIRED' | 'CANCELLED' | 'REJECTED', opts: { offerId?: string; onlyExpired?: boolean } = {}) {
  const r = await tx.query<{ id: string; rider_id: string }>(
    `update dispatch_offers set status = $2, responded_at = clock_timestamp()
      where order_id = $1 and status = 'PENDING'
        ${opts.offerId ? 'and id = $3' : ''}
        ${opts.onlyExpired ? 'and expires_at <= clock_timestamp()' : ''}
      returning id, rider_id`,
    opts.offerId ? [orderId, to, opts.offerId] : [orderId, to],
  );
  for (const row of r.rows) {
    await tx.query(`update riders set load = load - 1 where id = $1`, [row.rider_id]);
  }
  return r.rows;
}

export async function releaseAssignment(tx: Tx, orderId: string, to: 'COMPLETED' | 'CANCELLED') {
  const r = await tx.query<{ id: string; rider_id: string }>(
    `update rider_assignments set status = $2, released_at = clock_timestamp()
      where order_id = $1 and status = 'ACTIVE' returning id, rider_id`,
    [orderId, to],
  );
  for (const row of r.rows) {
    await tx.query(`update riders set load = load - 1 where id = $1`, [row.rider_id]);
    await emit(tx, { type: 'rider.capacity_freed', rider_id: row.rider_id, order_id: orderId });
  }
  return r.rows[0];
}
