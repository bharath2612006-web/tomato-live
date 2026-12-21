import type { Tx } from '../db/pool';

/**
 * Domain events written in the SAME transaction as the state change
 * (transactional outbox). pg_notify inside the transaction is delivered only
 * on COMMIT, so the relay wakes immediately; it also polls as a fallback.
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
  await tx.query(`select pg_notify('outbox', '')`);
}

export async function audit(tx: Tx, a: { actorId?: string | null; actorRole: string; action: string; entity: string; entityId?: string; details?: unknown }) {
  await tx.query(
    `insert into audit_logs(actor_id, actor_role, action, entity, entity_id, details) values ($1,$2,$3,$4,$5,$6)`,
    [a.actorId ?? null, a.actorRole, a.action, a.entity, a.entityId ?? null, JSON.stringify(a.details ?? {})],
  );
}
