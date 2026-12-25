import { pool } from '../db/pool';

/** Delete what nobody needs any more. */
export async function prune() {
  await pool.query(`delete from outbox where published_at < now() - interval '24 hours'`);
  await pool.query(`delete from dispatch_events where created_at < now() - interval '7 days'`);
  await pool.query(`delete from auth_sessions where expires_at < now() or revoked_at < now() - interval '7 days'`);
  await pool.query(`delete from idempotency_keys where expires_at < now()`);
  await pool.query(`delete from payment_rejections where created_at < now() - interval '7 days'`);
}
