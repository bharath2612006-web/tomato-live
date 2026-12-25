import type { Tx } from '../../db/pool';
import { config } from '../../config';

/**
 * SQL: the one freshness rule, by the database clock, for search, reservation, accept and every "online" shown.
 * The rider must be in contact AND their position must be recent: a phone repeating an old fix is not enough.
 * `l` is a rider_locations alias.
 */
export const freshSql = (l: string, secsParam: string) =>
  `(${l}.last_seen > clock_timestamp() - make_interval(secs => ${secsParam}) and ${l}.position_at > clock_timestamp() - make_interval(secs => ${secsParam}))`;
/** SQL: how old the position itself is, for ETAs and "last location" (never newer than the last contact). */
export const positionTimeSql = (l: string) => `least(${l}.last_seen, ${l}.position_at)`;

/** SQL: the version of a position: grows with every new one, whichever API instance stored it (database clock, in us). */
export const fixSql = (l: string) => `(extract(epoch from ${l}.position_at) * 1000000)::bigint`;

export type Unavailable = 'offline' | 'stale_location';

/**
 * May this rider take an order right now? Locks the rider row, so an availability change is either
 * fully before or fully after the caller's decision. Lock order: the caller already holds the order
 * and offer rows. The location row is read without a lock (pings are written in large batches) and in
 * its own statement, so it is as new as possible after any wait for the rider row.
 */
export async function whyUnavailable(tx: Tx, riderId: string): Promise<Unavailable | null> {
  const r = (await tx.query(`select status from riders where id=$1 for no key update`, [riderId])).rows[0];
  if (r?.status !== 'ONLINE') return 'offline';
  const fresh = await tx.query(`select 1 from rider_locations l where l.rider_id=$1 and ${freshSql('l', '$2')}`, [riderId, config.RIDER_OFFLINE_AFTER_SECONDS]);
  return fresh.rowCount ? null : 'stale_location';
}
