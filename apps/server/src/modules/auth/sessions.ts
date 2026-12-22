import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../../config';
import { one, withTx, type Tx } from '../../db/pool';
import { AppError, forbidden } from '../../lib/errors';
import { audit } from '../../lib/outbox';
import type { Actor, Role } from './auth';

const hashOf = (token: string) => createHash('sha256').update(token).digest();
const invalid = () => new AppError(401, 'INVALID_REFRESH_TOKEN', 'Your session has ended. Sign in again.');

async function issue(tx: Tx, sessionId: string) {
  const token = randomBytes(32).toString('base64url');
  await tx.query(
    `insert into refresh_tokens(token_hash, session_id, expires_at)
     select $1, id, least(expires_at, now() + make_interval(secs => $3)) from auth_sessions where id = $2`,
    [hashOf(token), sessionId, config.REFRESH_IDLE_TTL_SECONDS]);
  return token;
}

export const startSession = (userId: string) => withTx(async (tx) => {
  const s = await one(`insert into auth_sessions(user_id, expires_at) values ($1, now() + make_interval(secs => $2)) returning id`, [userId, config.REFRESH_MAX_TTL_SECONDS], tx);
  return issue(tx, s!.id);
});

/**
 * Exchange a refresh token for a new one. Each token works once. Seeing a used token again means two
 * parties hold it, so the whole session ends. The only exception is a short grace window for a client
 * whose response was lost on the way.
 *
 * The session row is locked first by every rotation and revocation, so a revocation can never miss a
 * token that a concurrent rotation is about to insert.
 */
export async function rotate(token: string): Promise<{ actor: Actor; name: string; email: string | null; refreshToken: string }> {
  const head = await one(`select session_id from refresh_tokens where token_hash = $1`, [hashOf(token)]);
  if (!head) throw invalid();
  // The outcome is returned, not thrown, so that a revocation commits.
  const out = await withTx(async (tx) => {
    const s = await one(`select user_id, revoked_at is null and expires_at > now() live from auth_sessions where id = $1 for update`, [head.session_id], tx);
    if (!s?.live) return null;
    const t = await one(
      `select expires_at > now() live, used_at, used_at < clock_timestamp() - make_interval(secs => $2) reused from refresh_tokens where token_hash = $1`,
      [hashOf(token), config.REFRESH_REUSE_GRACE_SECONDS], tx);
    if (!t?.live) return null;
    const u = await one(`select id, role, name, email from users where id = $1`, [s.user_id], tx);
    if (!u) return null;
    if (t.reused) {
      await revoke(tx, head.session_id, 'token_reuse');
      await audit(tx, { actorId: u.id, actorRole: u.role, action: 'refresh_token_reuse', entity: 'auth_session', entityId: head.session_id });
      return null;
    }
    if (!t.used_at) await tx.query(`update refresh_tokens set used_at = clock_timestamp() where token_hash = $1`, [hashOf(token)]);
    return { actor: { id: u.id, role: u.role as Role }, name: u.name, email: u.email, refreshToken: await issue(tx, head.session_id) };
  });
  if (!out) throw invalid();
  return out;
}

const revoke = (tx: Tx, sessionId: string, reason: 'logout' | 'token_reuse') =>
  tx.query(`update auth_sessions set revoked_at = now(), revoked_reason = $2 where id = $1 and revoked_at is null`, [sessionId, reason]);

/** Idempotent: an unknown or already ended session is simply signed out. */
export const endSession = (token: string) => withTx(async (tx) => {
  const t = await one(`select session_id from refresh_tokens where token_hash = $1`, [hashOf(token)], tx);
  if (t) await revoke(tx, t.session_id, 'logout');
});

export const endAllSessions = (userId: string) => withTx(async (tx) =>
  (await tx.query(`update auth_sessions set revoked_at = now(), revoked_reason = 'logout_all' where user_id = $1 and revoked_at is null`, [userId])).rowCount ?? 0);

// ---- Browser transport -------------------------------------------------------
// One HttpOnly cookie per role, because the demo runs several roles side by side in one browser.
// Page scripts can never read it, and it is sent to /api/auth only.
const cookieName = (role: Role) => `tl_refresh_${role.toLowerCase()}`;

export function setRefreshCookie(reply: FastifyReply, role: Role, token: string | null) {
  const attrs = ['Path=/api/auth', 'HttpOnly', `SameSite=${config.COOKIE_SAMESITE}`, `Max-Age=${token ? config.REFRESH_IDLE_TTL_SECONDS : 0}`];
  if (config.COOKIE_SECURE || config.COOKIE_SAMESITE === 'None') attrs.push('Secure');
  reply.header('set-cookie', [`${cookieName(role)}=${token ?? ''}`, ...attrs].join('; '));
}

export function readRefreshCookie(req: FastifyRequest, role: Role): string | undefined {
  const name = `${cookieName(role)}=`;
  const value = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(name))?.slice(name.length);
  if (!value) return undefined;
  // A cookie is attached by the browser whoever asked, so the asking page must be ours.
  const origin = req.headers.origin;
  if (origin && !config.CORS_ORIGINS.split(',').map((o) => o.trim()).includes(origin)) throw forbidden('This origin may not use the session.');
  return value;
}
