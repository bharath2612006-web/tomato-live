import { afterCommit, type Tx } from '../db/pool';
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
