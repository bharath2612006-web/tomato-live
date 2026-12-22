import { beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { config } from '../../src/config';
import { api as call, expectStatus } from '../helpers';

// Each test signs in from its own address, so the per-IP limits do not carry over between tests.
let ip = '192.0.2.1';
beforeEach(() => { ip = `10.${[0, 0, 0].map(() => 1 + Math.floor(Math.random() * 250)).join('.')}`; });
const api = (method: Parameters<typeof call>[0], url: string, opts: Parameters<typeof call>[2] = {}) => call(method, url, { remoteAddress: ip, ...opts });
let n = 0;
async function account() {
  const r = expectStatus(await api('POST', '/api/auth/register', { body: { email: `s${process.pid}-${++n}@test.local`, password: 'longpassword', name: 'T', include_refresh_token: true } }), 201);
  return { id: r.body.user.id as string, access: r.body.access_token as string, refresh: r.body.refresh_token as string, cookie: String(r.headers['set-cookie']) };
}
const refresh = (refresh_token: string) => api('POST', '/api/auth/refresh', { body: { refresh_token } });
const age = (id: string, s: number) => pool.query(`update refresh_tokens t set used_at = used_at - make_interval(secs => $2) from auth_sessions s where s.id=t.session_id and s.user_id=$1 and used_at is not null`, [id, s]);

describe('refresh tokens', () => {
  it('access tokens are short-lived; the refresh token renews them and is stored only as a hash', async () => {
    const a = await account();
    const r = expectStatus(await refresh(a.refresh), 200);
    expect(r.body.expires_in).toBe(15 * 60);
    expect(r.body.refresh_token).not.toBe(a.refresh);
    expectStatus(await api('GET', '/api/auth/me', { token: r.body.access_token }), 200);
    const stored = JSON.stringify((await pool.query(`select encode(token_hash,'escape') h from refresh_tokens`)).rows);
    expect(stored).not.toContain(a.refresh);
    expect((await refresh('x'.repeat(43))).body.error.code).toBe('INVALID_REFRESH_TOKEN');
  });

  it('replaying a used token ends the whole session, including the newest token', async () => {
    const a = await account();
    const second = (await refresh(a.refresh)).body.refresh_token;
    await age(a.id, 60);
    expect((await refresh(a.refresh)).status).toBe(401);   // the thief (or the victim) replays
    expect((await refresh(second)).status).toBe(401);      // so nobody keeps the session
    const s = (await pool.query(`select revoked_reason from auth_sessions where user_id=$1`, [a.id])).rows[0];
    expect(s.revoked_reason).toBe('token_reuse');
    expect((await pool.query(`select 1 from audit_logs where action='refresh_token_reuse' and actor_id=$1`, [a.id])).rowCount).toBe(1);
  });

  it('a retry within the grace window still works (lost response)', async () => {
    const a = await account();
    await refresh(a.refresh);
    const again = expectStatus(await refresh(a.refresh), 200);
    expectStatus(await refresh(again.body.refresh_token), 200);
  });

  it('revocation racing 20 concurrent rotations leaves no usable token', async () => {
    for (let round = 0; round < 5; round++) {
      ip = `10.0.${round}.${1 + Math.floor(Math.random() * 250)}`;
      const a = await account();
      const results = await Promise.all([
        ...Array.from({ length: 20 }, () => refresh(a.refresh)),
        api('POST', '/api/auth/logout', { body: { refresh_token: a.refresh } }),
      ]);
      expect(results[20]!.status, JSON.stringify(results[20]!.body)).toBe(200); // the race only means something if the logout took effect
      const issued = results.slice(0, 20).filter((r) => r.status === 200).map((r) => r.body.refresh_token);
      for (const t of issued) expect((await refresh(t)).status).toBe(401);
    }
  });

  it('respects idle and absolute expiry', async () => {
    const a = await account();
    await pool.query(`update refresh_tokens t set expires_at = now() - interval '1 second' from auth_sessions s where s.id=t.session_id and s.user_id=$1`, [a.id]);
    expect((await refresh(a.refresh)).status).toBe(401);
    const b = await account();
    await pool.query(`update auth_sessions set expires_at = now() + interval '1 hour' where user_id=$1`, [b.id]);
    await refresh(b.refresh);
    const max = (await pool.query(`select max(t.expires_at) <= max(s.expires_at) ok from refresh_tokens t join auth_sessions s on s.id=t.session_id where s.user_id=$1 and t.used_at is null`, [b.id])).rows[0];
    expect(max.ok).toBe(true); // rotation never extends past the absolute limit
  });

  it('logout-all ends every session', async () => {
    const a = await account();
    const me = (await pool.query(`select email from users where id=$1`, [a.id])).rows[0].email;
    const b = (await api('POST', '/api/auth/login', { body: { email: me, password: 'longpassword', include_refresh_token: true } })).body.refresh_token;
    expect((await api('POST', '/api/auth/logout-all', { token: a.access })).body.sessions_ended).toBe(2);
    expect((await refresh(a.refresh)).status).toBe(401);
    expect((await refresh(b)).status).toBe(401);
  });
});

describe('browser cookie', () => {
  it('is HttpOnly, limited to /api/auth, and not echoed in the body', async () => {
    const a = await account();
    expect(a.cookie).toMatch(/^tl_refresh_customer=/);
    for (const attr of ['HttpOnly', 'Path=/api/auth', 'SameSite=Lax']) expect(a.cookie).toContain(attr);
    const pair = a.cookie.split(';')[0]!;
    const origin = config.CORS_ORIGINS.split(',')[0]!;
    const ok = expectStatus(await api('POST', '/api/auth/refresh', { body: { role: 'CUSTOMER' }, headers: { cookie: pair, origin } }), 200);
    expect(ok.body.refresh_token).toBeUndefined();
    expect(String(ok.headers['set-cookie'])).not.toContain(pair);
  });

  it('refuses a foreign origin and does not burn the token', async () => {
    const a = await account();
    const cookie = a.cookie.split(';')[0]!;
    expect((await api('POST', '/api/auth/refresh', { body: { role: 'CUSTOMER' }, headers: { cookie, origin: 'https://evil.example' } })).status).toBe(403);
    expectStatus(await refresh(a.refresh), 200);
  });

  it('one role cannot be renewed with another role’s cookie, and a dead cookie is cleared', async () => {
    const a = await account();
    const cookie = a.cookie.split(';')[0]!;
    expect((await api('POST', '/api/auth/refresh', { body: { role: 'ADMIN' }, headers: { cookie } })).status).toBe(401);
    await api('POST', '/api/auth/logout', { body: { role: 'CUSTOMER' }, headers: { cookie } });
    const dead = await api('POST', '/api/auth/refresh', { body: { role: 'CUSTOMER' }, headers: { cookie } });
    expect(dead.status).toBe(401);
    expect(String(dead.headers['set-cookie'])).toContain('Max-Age=0');
  });
});
