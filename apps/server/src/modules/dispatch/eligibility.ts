import type { Tx } from '../../db/pool';

/**
 * SQL: the one freshness rule, by the database clock, for search, reservation and every "online" shown.
 * The rider must be in contact AND their position must be recent: a phone repeating an old fix is not enough.
 * `l` is a rider_locations alias.
 */
export const freshSql = (l: string, secsParam: string) =>
  `(${l}.last_seen > clock_timestamp() - make_interval(secs => ${secsParam}) and ${l}.position_at > clock_timestamp() - make_interval(secs => ${secsParam}))`;
/** SQL: how old the position itself is, for ETAs and "last location" (never newer than the last contact). */
export const positionTimeSql = (l: string) => `least(${l}.last_seen, ${l}.position_at)`;

/** SQL: the version of a position: grows with every new one, whichever API instance stored it (database clock, in us). */
export const fixSql = (l: string) => `(extract(epoch from ${l}.position_at) * 1000000)::bigint`;

/**
 * Is this rider switched on right now? Locks the rider row, so an availability change is either
 * fully before or fully after the caller's decision. Lock order: the caller already holds the order
 * and offer rows. The age of their location doesn't matter here: only riders with a fresh one get an
 * offer, and answering it within its 30 s is itself contact.
 */
export async function isSwitchedOn(tx: Tx, riderId: string) {
  return (await tx.query(`select status from riders where id=$1 for no key update`, [riderId])).rows[0]?.status === 'ONLINE';
}
