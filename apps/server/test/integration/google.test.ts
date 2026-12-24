import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { config } from '../../src/config';
import { api as call, expectStatus } from '../helpers';

/** Stands in for Google: publishes a public key and signs ID tokens with the private one. */
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const cfg = config as { GOOGLE_CLIENT_ID: string; GOOGLE_JWKS_URL: string };
type Key = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let server: Server, key: Key, otherKey: Key;
beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  server = createServer((req, res) => {
    if (req.url === '/broken') return res.writeHead(500).end();
    return res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cfg.GOOGLE_CLIENT_ID = CLIENT_ID;
  cfg.GOOGLE_JWKS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`;
});
afterAll(() => { cfg.GOOGLE_CLIENT_ID = ''; server.close(); });

let ip = '';
beforeEach(() => { ip = `10.${[0, 0, 0].map(() => 1 + Math.floor(Math.random() * 250)).join('.')}`; });
const api = (method: string, url: string, opts: Parameters<typeof call>[2] = {}) => call(method, url, { remoteAddress: ip, ...opts });

type Claims = { sub?: string; email?: string; email_verified?: boolean; name?: string; aud?: string; iss?: string; exp?: string | number };
const person = () => { const id = randomUUID(); return { sub: `g-${id}`, email: `${id}@gmail.com`, email_verified: true, name: 'Meera Iyer' }; };
const idToken = (c: Claims, signer = key) => {
  const { aud = CLIENT_ID, iss = 'https://accounts.google.com', exp = '1h', sub, ...rest } = c;
  const t = new SignJWT(rest).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setAudience(aud).setIssuer(iss).setIssuedAt().setExpirationTime(exp);
  return (sub ? t.setSubject(sub) : t).sign(signer);
};
const google = async (c: Claims, extra: object = {}) => api('POST', '/api/auth/google', { body: { credential: await idToken(c), ...extra } });
const users = async (email: string) => (await pool.query(`select id, role, google_sub, password_hash from users where email=$1`, [email])).rows;

describe('Google sign-in', () => {
  it('creates a customer account the first time and signs in to the same one after that', async () => {
    const p = person();
    const a = expectStatus(await google(p), 201);
    expect(a.body).toMatchObject({ token_type: 'Bearer', expires_in: 900, user: { role: 'CUSTOMER', name: 'Meera Iyer', email: p.email } });
    expect(String(a.headers['set-cookie'])).toMatch(/tl_refresh_customer=.+HttpOnly/);
    expect((await api('GET', '/api/auth/me', { token: a.body.access_token })).body.user.id).toBe(a.body.user.id);
    // Google's sub is the identity: it stays the same when the person changes their address.
    const b = expectStatus(await google({ ...p, email: `new-${p.email}` }), 200);
    expect(b.body.user).toMatchObject({ id: a.body.user.id, email: p.email });
    expect(await users(p.email)).toHaveLength(1);
  });

  it('the new customer can order and refresh the session like anyone else', async () => {
    const r = await google(person(), { include_refresh_token: true });
    expectStatus(await api('POST', '/api/auth/refresh', { body: { refresh_token: r.body.refresh_token } }), 200);
    expectStatus(await api('GET', '/api/orders', { token: r.body.access_token }), 200);
  });

  it('ten first sign-ins at once make one account', async () => {
    const p = person();
    const res = await Promise.all(Array.from({ length: 10 }, () => google(p)));
    expect(new Set(res.map((r) => r.body.user?.id)).size).toBe(1);
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await users(p.email)).toHaveLength(1);
  });

  it('refuses tokens that Google did not issue to this app', async () => {
    const p = person();
    const bad: Array<[string, string]> = [
      ['another key', await idToken(p, otherKey)],
      ['another app', await idToken({ ...p, aud: 'evil.apps.googleusercontent.com' })],
      ['another issuer', await idToken({ ...p, iss: 'https://accounts.example.com' })],
      ['expired', await idToken({ ...p, exp: Math.floor(Date.now() / 1000) - 120 })],
      ['no subject', await idToken({ ...p, sub: undefined })],
      ['not a token', 'x'.repeat(40)],
      ['unsigned', `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ ...p, aud: CLIENT_ID, iss: 'https://accounts.google.com' })).toString('base64url')}.`],
    ];
    for (const [why, credential] of bad) {
      const r = await api('POST', '/api/auth/google', { body: { credential } });
      expect([why, r.status, r.body.error?.code]).toEqual([why, 401, 'INVALID_GOOGLE_TOKEN']);
    }
    expect(await users(p.email)).toHaveLength(0);
  });

  it('refuses an address Google has not verified', async () => {
    const p = person();
    const r = await google({ ...p, email_verified: false });
    expect([r.status, r.body.error.code]).toEqual([403, 'EMAIL_NOT_VERIFIED']);
    expect(await users(p.email)).toHaveLength(0);
  });

  it('links to an existing password account only with that password', async () => {
    const p = person();
    const reg = expectStatus(await api('POST', '/api/auth/register', { body: { email: p.email, password: 'longpassword', name: 'M' } }), 201);
    const ask = await google(p);
    expect([ask.status, ask.body.error.code, ask.body.access_token]).toEqual([409, 'PASSWORD_REQUIRED_TO_LINK', undefined]);
    expect((await google(p, { password: 'wrong-password' })).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await users(p.email))[0].google_sub).toBeNull();
    expect(expectStatus(await google(p, { password: 'longpassword' }), 200).body.user.id).toBe(reg.body.user.id);
    expectStatus(await google(p), 200); // linked: no password from now on
    expectStatus(await api('POST', '/api/auth/login', { body: { email: p.email, password: 'longpassword' } }), 200); // which still works
  });

  it('never moves an account to a second Google identity', async () => {
    const p = person();
    expectStatus(await google(p), 201);
    const r = await google({ ...p, sub: 'g-someone-else' });
    expect([r.status, r.body.error.code]).toEqual([409, 'GOOGLE_ACCOUNT_MISMATCH']);
    // An account without a password cannot be opened with one.
    expect((await api('POST', '/api/auth/login', { body: { email: p.email, password: 'x' } })).body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('says so when Google cannot be reached, and stays off without a client id', async () => {
    const credential = await idToken(person());
    const saved = { ...cfg };
    try {
      for (const url of ['http://127.0.0.1:9/certs', saved.GOOGLE_JWKS_URL.replace('/certs', '/broken')]) {
        cfg.GOOGLE_JWKS_URL = url;
        const down = await api('POST', '/api/auth/google', { body: { credential } });
        expect([down.status, down.body.error.code]).toEqual([503, 'GOOGLE_UNAVAILABLE']);
      }
      expect((await api('GET', '/api/auth/options')).body).toEqual({ google_client_id: CLIENT_ID });
      cfg.GOOGLE_CLIENT_ID = '';
      const off = await api('POST', '/api/auth/google', { body: { credential } });
      expect([off.status, off.body.error.code]).toEqual([404, 'GOOGLE_SIGN_IN_DISABLED']);
      expect((await api('GET', '/api/auth/options')).body).toEqual({ google_client_id: null });
    } finally {
      cfg.GOOGLE_CLIENT_ID = saved.GOOGLE_CLIENT_ID;
      cfg.GOOGLE_JWKS_URL = saved.GOOGLE_JWKS_URL;
    }
  });
});
