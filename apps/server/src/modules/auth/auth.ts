import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import { hash, verify } from '@node-rs/argon2';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../../config';
import { AppError, forbidden, unauthorized } from '../../lib/errors';

export type Role = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';
export type Actor = { id: string; role: Role };

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
    rawBody?: Buffer;
  }
}

const key = new TextEncoder().encode(config.JWT_SECRET);
const ISSUER = 'tomato-live';

export async function signToken(actor: Actor, ttlSeconds = config.JWT_TTL_SECONDS) {
  return new SignJWT({ role: actor.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(actor.id)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(key);
}

export async function verifyToken(token: string): Promise<Actor> {
  try {
    const { payload } = await jwtVerify(token, key, { issuer: ISSUER, algorithms: ['HS256'] });
    const role = payload.role as Role;
    if (!payload.sub || !['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'].includes(role)) throw unauthorized('Invalid token.');
    return { id: payload.sub, role };
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (e instanceof joseErrors.JWTExpired) throw new AppError(401, 'TOKEN_EXPIRED', 'Token has expired.');
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid token.');
  }
}

// Argon2id (OWASP-recommended parameters).
export const hashPassword = (pw: string) => hash(pw, { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = (hashed: string, pw: string) => verify(hashed, pw).catch(() => false);

/** preHandler: require a valid bearer token. */
export async function authenticate(req: FastifyRequest, _reply: FastifyReply) {
  const h = req.headers.authorization;
  if (!h || !/^Bearer\s+/i.test(h)) throw unauthorized();
  req.actor = await verifyToken(h.replace(/^Bearer\s+/i, '').trim());
}

/** preHandler factory: require one of the roles (after authenticate). */
export const requireRole = (...roles: Role[]) => async (req: FastifyRequest) => {
  if (!req.actor) throw unauthorized();
  if (!roles.includes(req.actor.role)) throw forbidden(`This action requires role ${roles.join(' or ')}.`);
};

export const actorOf = (req: FastifyRequest): Actor => {
  if (!req.actor) throw unauthorized();
  return req.actor;
};

/** Riders may only act on their own /api/riders/:id resources (admins may read). */
export function assertSelf(actor: Actor, id: string, opts: { allowAdmin?: boolean } = {}) {
  if (actor.id === id) return;
  if (opts.allowAdmin && actor.role === 'ADMIN') return;
  throw forbidden('You can only access your own resources.');
}
