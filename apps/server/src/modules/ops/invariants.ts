import { pool } from '../../db/pool';

/**
 * Correctness probes, run after load tests and live in the ops dashboard.
 * Every query must return ZERO rows on a correct system.
 */
export const INVARIANT_QUERIES = {
  double_assignment: {
    description: 'An order assigned (active or completed) to more than one rider',
    sql: `select order_id, count(*) n, array_agg(rider_id) riders from rider_assignments where status in ('ACTIVE','COMPLETED') group by order_id having count(*) > 1`,
  },
  multiple_active_assignments: {
    description: 'More than one ACTIVE assignment for an order',
    sql: `select order_id, count(*) n from rider_assignments where status='ACTIVE' group by order_id having count(*) > 1`,
  },
  capacity_violation: {
    description: 'Rider holding more active assignments than capacity',
    sql: `select r.id, r.capacity, count(a.*) active from riders r join rider_assignments a on a.rider_id=r.id and a.status='ACTIVE' group by r.id having count(a.*) > r.capacity`,
  },
  load_mismatch: {
    description: 'riders.load differs from pending offers + active assignments (capacity leak)',
    sql: `select r.id, r.load,
             (select count(*) from dispatch_offers d where d.rider_id=r.id and d.status='PENDING') pending,
             (select count(*) from rider_assignments a where a.rider_id=r.id and a.status='ACTIVE') active
            from riders r
           where r.load <> (select count(*) from dispatch_offers d where d.rider_id=r.id and d.status='PENDING')
                         + (select count(*) from rider_assignments a where a.rider_id=r.id and a.status='ACTIVE')`,
  },
  multiple_pending_offers: {
    description: 'More than one PENDING offer for an order',
    sql: `select order_id, count(*) from dispatch_offers where status='PENDING' group by order_id having count(*) > 1`,
  },
  accepted_after_expiry: {
    description: 'Offer accepted after its expiry time',
    sql: `select id, expires_at, responded_at from dispatch_offers where status='ACCEPTED' and responded_at > expires_at`,
  },
  terminal_with_live_dispatch: {
    description: 'Delivered/cancelled order still holding a pending offer or active assignment',
    sql: `select o.id, o.status from orders o where o.status in ('DELIVERED','CANCELLED')
            and (exists (select 1 from dispatch_offers d where d.order_id=o.id and d.status='PENDING')
              or exists (select 1 from rider_assignments a where a.order_id=o.id and a.status='ACTIVE'))`,
  },
  rider_pointer_mismatch: {
    description: 'orders.rider_id disagrees with the active assignment',
    sql: `select o.id from orders o join rider_assignments a on a.order_id=o.id and a.status='ACTIVE' where o.rider_id is distinct from a.rider_id`,
  },
  accepted_without_payment: {
    description: 'Order past PLACED without a successful payment',
    sql: `select id, status, payment_status from orders where status not in ('PLACED','CANCELLED') and payment_status not in ('PAID','REFUNDED')`,
  },
  duplicate_payments: {
    description: 'More than one payment for an order',
    sql: `select order_id, count(*) from payments group by order_id having count(*) > 1`,
  },
} as const;

export async function runInvariants(scopeTag?: string) {
  const results: Array<{ name: string; description: string; violations: number; sample: unknown[] }> = [];
  for (const [name, q] of Object.entries(INVARIANT_QUERIES)) {
    const r = await pool.query(`select * from (${q.sql}) v limit 20`);
    const count = r.rows.length;
    results.push({ name, description: q.description, violations: count, sample: r.rows.slice(0, 5) });
  }
  return { ok: results.every((r) => r.violations === 0), checked_at: new Date().toISOString(), scope: scopeTag ?? 'all', results };
}
