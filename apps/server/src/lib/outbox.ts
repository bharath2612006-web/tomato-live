import { afterCommit, pool, withTx, type Tx } from '../db/pool';
import { conflict, notFound } from './errors';
import { channel, redis } from './redis';

export const OUTBOX_WAKE = channel('outbox:wake');

/**
 * Domain events written in the SAME transaction as the state change
 * (transactional outbox). After the commit a Redis message wakes the relay; if it is lost,
 * the relay's poll finds the row.
 *
 * Not NOTIFY: PostgreSQL makes every transaction that used NOTIFY commit under one database-wide
 * lock. Commits then queue behind each other while still holding their order and rider row locks,
 * and more instances made that queue longer (measured: docs/performance-results.md).
 */
export type DomainEvent = {
  type: string;
  order_id?: string;
  customer_id?: string;
  restaurant_id?: string;
  rider_id?: string;
  data?: Record<string, unknown>;
};

export async function emit(tx: Tx, ev: DomainEvent) {
  await tx.query(
    `insert into outbox(topic, aggregate_id, payload) values ($1, $2, $3)`,
    [ev.type, ev.order_id ?? null, JSON.stringify({ ...ev, at: new Date().toISOString() })],
  );
  afterCommit(tx, wakeRelay);
}

let waking = false;
/** One message per event-loop turn is enough: a drain picks up everything committed so far. */
function wakeRelay() {
  if (waking) return;
  waking = true;
  setImmediate(() => { waking = false; redis.publish(OUTBOX_WAKE, '').catch(() => undefined); });
}

export async function audit(tx: Tx, a: { actorId?: string | null; actorRole: string; action: string; entity: string; entityId?: string; details?: unknown }) {
  await tx.query(
    `insert into audit_logs(actor_id, actor_role, action, entity, entity_id, details) values ($1,$2,$3,$4,$5,$6)`,
    [a.actorId ?? null, a.actorRole, a.action, a.entity, a.entityId ?? null, JSON.stringify(a.details ?? {})],
  );
}

/** Events that wait behind a failed or delayed one of the same order. */
const HELD_BACK = `(select count(*) from outbox w where w.aggregate_id = o.aggregate_id and w.id > o.id and w.published_at is null)`;

export async function outboxHealth() {
  return (await pool.query(
    `select count(*) filter (where failed_at is null) backlog,
            round(extract(epoch from clock_timestamp() - min(created_at) filter (where failed_at is null)))::int oldest_unpublished_s,
            count(*) filter (where failed_at is null and attempts > 0) retrying,
            count(*) filter (where failed_at is not null) failed,
            coalesce(sum(${HELD_BACK}) filter (where failed_at is not null), 0)::int held_back
       from outbox o where published_at is null`)).rows[0] as { backlog: number; oldest_unpublished_s: number | null; retrying: number; failed: number; held_back: number };
}

export async function failedEvents(limit: number) {
  return (await pool.query(
    `select o.id, o.topic, o.aggregate_id order_id, o.payload, o.created_at, o.failed_at, o.attempts, o.replays, o.last_error, ${HELD_BACK} held_back
       from outbox o where o.failed_at is not null and o.published_at is null order by o.id limit $1`, [limit])).rows;
}

/**
 * Give failed events another round of attempts; without an id, the oldest 500. The relay then publishes them and
 * whatever waited behind them in the original order. Consumers are idempotent, so sending one twice is safe.
 */
export async function retryFailed(actorId: string, id?: number) {
  return withTx(async (tx) => {
    const r = await tx.query(
      `with due as (select id, attempts, last_error, failed_at from outbox where failed_at is not null and published_at is null and ($1::bigint is null or id=$1) order by id limit 500 for update)
       update outbox o set failed_at=null, next_attempt_at=null, replays=o.replays+1 from due where o.id=due.id
       returning o.id, due.attempts, due.last_error, due.failed_at`, [id ?? null]);
    if (id != null && !r.rowCount) {
      if (!(await tx.query(`select 1 from outbox where id=$1`, [id])).rowCount) throw notFound('Event');
      throw conflict('EVENT_NOT_FAILED', 'Only an event that has failed can be sent again.');
    }
    for (const e of r.rows) await audit(tx, { actorId, actorRole: 'ADMIN', action: 'outbox.retry', entity: 'outbox', entityId: String(e.id), details: { attempts: e.attempts, last_error: e.last_error, failed_at: e.failed_at } });
    if (r.rowCount) afterCommit(tx, wakeRelay);
    return r.rowCount ?? 0;
  });
}
