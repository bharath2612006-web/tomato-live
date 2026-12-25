import { config } from '../config';
import { pool } from '../db/pool';
import { redis } from '../lib/redis';
import { fixSql, positionTimeSql } from '../modules/dispatch/eligibility';
import { staleAfter } from '../modules/tracking/eta';
import { CH } from '../modules/tracking/live';
import { publishOrderEta } from '../modules/tracking/snapshot';

const PARALLEL = 8;
const TOLD_FOR_S = 900; // longer than idle riders are looked at; renewed while a rider with orders stays silent

/**
 * A silent rider sends nothing that could update the customers who are watching, so the worker does it: once when
 * their position stops being precise, and once when they count as offline and no arrival time can be given.
 * One query for everybody, not a timer per stream. What was said is remembered with the position it was about, so a
 * new position ends the silence by itself, and a worker that was down catches up. Eligibility for new
 * orders does not depend on this: it is computed from the position's age in every query.
 */
export async function announceSilentRiders() {
  const old = (secs: string) => `${positionTimeSql('l')} < clock_timestamp() - make_interval(secs => ${secs})`;
  const { rows } = await pool.query<{ rider_id: string; fix: number; offline: boolean; orders: string[] }>(
    `select l.rider_id, ${fixSql('l')} fix, ${old('$2')} offline, coalesce(a.orders, '{}') orders
       from rider_locations l
       left join (select rider_id, array_agg(order_id::text) orders from rider_assignments where status='ACTIVE' group by rider_id) a using (rider_id)
      where ${old('$1')} and (a.rider_id is not null or (${old('$2')} and ${positionTimeSql('l')} > clock_timestamp() - interval '10 minutes'))`,
    [staleAfter(), config.RIDER_OFFLINE_AFTER_SECONDS]);
  if (!rows.length) return;
  const key = (r: { rider_id: string }) => `silent:${r.rider_id}`;
  const about = (r: { offline: boolean; fix: number }) => `${r.offline ? 'offline' : 'stale'}:${r.fix}`;
  const told = await redis.mget(rows.map(key));
  const tell = async (r: (typeof rows)[number], before: string | null) => {
    if (before !== about(r)) {
      for (const id of r.orders) await publishOrderEta(id);
      if (r.offline) await redis.publish(CH.ops, JSON.stringify({ event: 'rider_offline', data: { rider_id: r.rider_id } }));
    }
    await redis.set(key(r), about(r), 'EX', TOLD_FOR_S);
  };
  // Remembered only after it was sent: if that fails, the next run tries again.
  const todo = rows.map((r, i) => () => tell(r, told[i]!));
  const failed: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, async () => {
    for (let f = todo.shift(); f; f = todo.shift()) await f().catch((err) => { failed.push(err); });
  }));
  if (failed.length) throw failed[0];
}
