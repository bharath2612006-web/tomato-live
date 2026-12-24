import { z } from 'zod';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { pool, one, withTx } from '../../db/pool';
import { AppError, conflict } from '../../lib/errors';
import { doc, parse } from '../../lib/http';
import { rateLimit } from '../../lib/ratelimit';
import { authenticate, actorOf, hashPassword, signToken, verifyPassword, type Actor } from './auth';
import { endAllSessions, endSession, readRefreshCookie, rotate, setRefreshCookie, startSession } from './sessions';
import { signInWithGoogle } from './google';
import { config } from '../../config';

const RoleName = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']);
const wantsToken = z.boolean().optional().describe('Also return `refresh_token` in the body (for clients without a cookie jar). Browsers should rely on the HttpOnly cookie.');
const Login = z.object({ email: z.email(), password: z.string().min(1).max(200), include_refresh_token: wantsToken });
const Refresh = z.object({
  role: RoleName.optional().describe('Which signed-in role to renew, when using the cookie'),
  refresh_token: z.string().min(20).max(200).optional().describe('Instead of the cookie'),
}).refine((b) => b.role || b.refresh_token, { message: 'Provide role (cookie) or refresh_token.' });
const Google = z.object({
  credential: z.string().min(20).max(4096).describe('The ID token that Google returns to the page'),
  password: z.string().min(1).max(200).optional().describe('Only to connect Google to an existing account with the same email'),
  include_refresh_token: wantsToken,
});
const Register = z.object({
  email: z.email(),
  password: z.string().min(8).max(200),
  name: z.string().min(1).max(100),
  address: z.string().max(300).optional(),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
  include_refresh_token: wantsToken,
});

async function tokens(reply: FastifyReply, user: Actor & { name: string; email: string | null }, refreshToken: string, inBody = false) {
  setRefreshCookie(reply, user.role, refreshToken);
  return {
    access_token: await signToken({ id: user.id, role: user.role }), token_type: 'Bearer', expires_in: config.JWT_TTL_SECONDS,
    ...(inBody ? { refresh_token: refreshToken } : {}),
    user: { id: user.id, role: user.role, name: user.name, email: user.email },
  };
}

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/login', {
    schema: doc({ tags: ['Auth'], summary: 'Log in with email and password', body: Login, auth: false, errors: { 401: '`INVALID_CREDENTIALS`', 429: '`RATE_LIMITED`: wait `Retry-After` seconds' },
      description: 'Returns a 15-minute access token and sets an HttpOnly refresh cookie. Renew with POST /api/auth/refresh.',
      response: { 200: { description: 'JWT access token', example: { access_token: 'eyJ...', token_type: 'Bearer', expires_in: 900, user: { id: '...', role: 'CUSTOMER', name: 'Asha' } } } } }),
  }, async (req, reply) => {
    await rateLimit(req, 'auth');
    const body = parse(Login, req.body);
    const user = await one(`select id, role, name, email, password_hash from users where email = $1`, [body.email]);
    // Verify even when the user is missing to keep timing uniform.
    const ok = user?.password_hash ? await verifyPassword(user.password_hash, body.password) : (await verifyPassword('$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$0000000000000000000000000000000000000000000', body.password), false);
    if (!user || !ok) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    return tokens(reply, user as any, await startSession(user.id), body.include_refresh_token);
  });

  app.post('/api/auth/register', {
    schema: doc({ tags: ['Auth'], summary: 'Register a customer account', body: Register, auth: false, errors: { 409: '`EMAIL_TAKEN`' } }),
  }, async (req, reply) => {
    await rateLimit(req, 'auth');
    const body = parse(Register, req.body);
    const pw = await hashPassword(body.password);
    const user = await withTx(async (tx) => {
      const exists = await one(`select 1 from users where email=$1`, [body.email], tx);
      if (exists) throw conflict('EMAIL_TAKEN', 'An account with this email already exists.');
      const u = await one(`insert into users(role,email,password_hash,name) values ('CUSTOMER',$1,$2,$3) returning id, role, name, email`, [body.email, pw, body.name], tx);
      await tx.query(
        `insert into customers(id,address,location) values ($1,$2, case when $3::float8 is null then null else ST_SetSRID(ST_MakePoint($4,$3),4326)::geography end)`,
        [u.id, body.address ?? null, body.location?.lat ?? null, body.location?.lng ?? null],
      );
      return u;
    });
    reply.code(201);
    return tokens(reply, user, await startSession(user.id), body.include_refresh_token);
  });

  app.get('/api/auth/options', {
    schema: doc({ tags: ['Auth'], summary: 'Which sign-in methods this server offers', auth: false, description: '`google_client_id` is null when Google sign-in is off.' }),
  }, async () => ({ google_client_id: config.GOOGLE_CLIENT_ID || null }));

  app.post('/api/auth/google', {
    schema: doc({ tags: ['Auth'], summary: 'Sign in with Google, or create a customer account', body: Google, auth: false,
      description: 'Verifies the ID token against Google\'s keys. The first sign-in creates a customer account (201); later ones return 200. If the email already has a password account, the first call answers `PASSWORD_REQUIRED_TO_LINK`: repeat it with `password` to connect the two.',
      errors: {
        401: '`INVALID_GOOGLE_TOKEN`, or `INVALID_CREDENTIALS` for a wrong password', 403: '`EMAIL_NOT_VERIFIED`', 404: '`GOOGLE_SIGN_IN_DISABLED`',
        409: '`PASSWORD_REQUIRED_TO_LINK` or `GOOGLE_ACCOUNT_MISMATCH`', 429: '`RATE_LIMITED`: wait `Retry-After` seconds', 503: '`GOOGLE_UNAVAILABLE`',
      } }),
  }, async (req, reply) => {
    await rateLimit(req, 'auth');
    const body = parse(Google, req.body);
    const { user, created } = await signInWithGoogle(body.credential, body.password);
    if (created) reply.code(201);
    return tokens(reply, user, await startSession(user.id), body.include_refresh_token);
  });

  app.post('/api/auth/refresh', {
    schema: doc({ tags: ['Auth'], summary: 'Get a new access token', body: Refresh, auth: false, errors: { 401: '`INVALID_REFRESH_TOKEN`' },
      description: 'Uses the HttpOnly cookie of `role`, or `refresh_token` from the body (then the new one is returned in the body too). Every refresh token works once: replaying a used one ends the whole session (401 `INVALID_REFRESH_TOKEN`).' }),
  }, async (req, reply) => {
    await rateLimit(req, 'refresh');
    const body = parse(Refresh, req.body);
    const presented = body.refresh_token ?? readRefreshCookie(req, body.role!);
    if (!presented) throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'No session to renew. Sign in again.');
    try {
      const r = await rotate(presented);
      return await tokens(reply, { ...r.actor, name: r.name, email: r.email }, r.refreshToken, !!body.refresh_token);
    } catch (err) {
      if (err instanceof AppError && err.status === 401 && body.role) setRefreshCookie(reply, body.role, null);
      throw err;
    }
  });

  app.post('/api/auth/logout', {
    schema: doc({ tags: ['Auth'], summary: 'End this session', body: Refresh, auth: false, description: 'Revokes the refresh token and its session. Access tokens already issued stay valid until they expire (15 minutes at most).' }),
  }, async (req, reply) => {
    await rateLimit(req, 'logout');
    const body = parse(Refresh, req.body);
    const presented = body.refresh_token ?? readRefreshCookie(req, body.role!);
    if (presented) await endSession(presented);
    if (body.role) setRefreshCookie(reply, body.role, null);
    return { signed_out: true };
  });

  app.post('/api/auth/logout-all', {
    preHandler: authenticate, schema: doc({ tags: ['Auth'], summary: 'End every session of this account' }),
  }, async (req, reply) => {
    const a = actorOf(req);
    setRefreshCookie(reply, a.role, null);
    return { sessions_ended: await endAllSessions(a.id) };
  });

  app.get('/api/auth/me', { preHandler: authenticate, schema: doc({ tags: ['Auth'], summary: 'Current authenticated actor' }) }, async (req) => {
    const a = actorOf(req);
    const u = await one(
      `select u.id, u.role, u.name, u.email, u.tag, c.address,
              ST_Y(c.location::geometry) lat, ST_X(c.location::geometry) lng
         from users u left join customers c on c.id=u.id where u.id=$1`, [a.id], pool);
    if (!u) throw new AppError(401, 'UNAUTHORIZED', 'Account no longer exists.');
    const { lat, lng, address, ...user } = u;
    return { user: { ...user, ...(u.role === 'CUSTOMER' ? { address, location: lat != null ? { lat, lng } : null } : {}) } };
  });
}
