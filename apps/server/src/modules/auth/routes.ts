import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { pool, one, withTx } from '../../db/pool';
import { AppError, conflict } from '../../lib/errors';
import { doc, parse } from '../../lib/http';
import { rateLimit } from '../../lib/ratelimit';
import { authenticate, actorOf, hashPassword, signToken, verifyPassword } from './auth';
import { config } from '../../config';

const Login = z.object({ email: z.email(), password: z.string().min(1).max(200) });
const Register = z.object({
  email: z.email(),
  password: z.string().min(8).max(200),
  name: z.string().min(1).max(100),
  address: z.string().max(300).optional(),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
});

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/login', {
    schema: doc({ tags: ['Auth'], summary: 'Log in with email and password', body: Login, auth: false,
      response: { 200: { description: 'JWT access token', example: { access_token: 'eyJ...', token_type: 'Bearer', expires_in: 43200, user: { id: '...', role: 'CUSTOMER', name: 'Asha' } } } } }),
  }, async (req) => {
    await rateLimit(req, 'auth');
    const body = parse(Login, req.body);
    const user = await one(`select id, role, name, email, password_hash from users where email = $1`, [body.email]);
    // Verify even when the user is missing to keep timing uniform.
    const ok = user?.password_hash ? await verifyPassword(user.password_hash, body.password) : (await verifyPassword('$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$0000000000000000000000000000000000000000000', body.password), false);
    if (!user || !ok) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    const token = await signToken({ id: user.id, role: user.role });
    return { access_token: token, token_type: 'Bearer', expires_in: config.JWT_TTL_SECONDS, user: { id: user.id, role: user.role, name: user.name, email: user.email } };
  });

  app.post('/api/auth/register', {
    schema: doc({ tags: ['Auth'], summary: 'Register a customer account', body: Register, auth: false }),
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
    const token = await signToken({ id: user.id, role: user.role });
    reply.code(201);
    return { access_token: token, token_type: 'Bearer', expires_in: config.JWT_TTL_SECONDS, user };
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
