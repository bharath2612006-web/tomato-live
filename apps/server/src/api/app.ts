import Fastify, { LogController, type FastifyError } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { randomUUID } from 'node:crypto';
import { config } from '../config';
import { logger } from '../lib/logger';
import { AppError, overloaded } from '../lib/errors';
import { httpDuration, shedTotal } from '../lib/metrics';
import { shedRead } from '../lib/shed';
import { errorDoc } from '../lib/http';
import { LIMITS, type Bucket } from '../lib/ratelimit';
import { isOverload, pool } from '../db/pool';
import { authRoutes } from '../modules/auth/routes';
import { orderRoutes } from '../modules/orders/routes';
import { paymentRoutes } from '../modules/payments/routes';
import { riderRoutes } from '../modules/riders/routes';
import { restaurantRoutes } from '../modules/restaurants/routes';
import { evalRoutes } from '../modules/eval/routes';
import { trackingRoutes } from '../modules/tracking/routes';
import { supportRoutes } from '../modules/support/routes';
import { opsRoutes } from '../modules/ops/routes';
import { healthRoutes } from '../modules/ops/health';
import { simRoutes } from '../modules/sim/routes';

/** 'false' | 'true' | '<hops>' | '<ip,cidr,…>' → Fastify trustProxy value. */
function parseTrustProxy(v: string): boolean | string | ((address: string, hop: number) => boolean) {
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) { const hops = Number(v); return (_address, hop) => hop < hops; }
  return v;
}

export async function buildApp() {
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
    forceCloseConnections: true,
    trustProxy: parseTrustProxy(config.TRUST_PROXY),
    bodyLimit: 256 * 1024,
    genReqId: (req) => (req.headers['x-request-id'] as string)?.slice(0, 64) || randomUUID(),
    ajv: { customOptions: { coerceTypes: false } },
  });

  // Validation is done by zod inside handlers (single source of truth);
  // route JSON schemas exist only to generate OpenAPI docs.
  app.setValidatorCompiler(() => (data) => ({ value: data }));
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  // Keep the exact raw bytes for webhook HMAC verification.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    req.rawBody = body;
    if (body.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON.') as any, undefined);
    }
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } });
  await app.register(cors, {
    origin: config.CORS_ORIGINS.split(',').map((s) => s.trim()),
    credentials: true,
    exposedHeaders: ['x-request-id', 'idempotent-replayed', 'retry-after'],
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key', 'last-event-id', 'x-request-id'],
  });

  // A route's limit is documented where it is enforced: the last limited() in its preHandler.
  app.addHook('onRoute', (route) => {
    const bucket = [route.preHandler].flat().map((h) => (h as { bucket?: Bucket } | undefined)?.bucket).filter((b) => b !== undefined).at(-1);
    const response = route.schema?.response as Record<string, { description?: string }> | undefined;
    if (!bucket || !response) return;
    const l = LIMITS[bucket];
    const also = response[429]?.description;
    response[429] = errorDoc(`\`RATE_LIMITED\`: more than ${l.limit} per minute from one ${l.by === 'ip' ? 'address' : 'account'}; wait \`Retry-After\` seconds${also ? `. ${also}` : ''}`);
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description: 'Order dispatch and live tracking backend. Money is in integer paise (INR minor units). Errors always look like `{"error": {"code", "message", "request_id", "details"}}`. Every request may get 503 `OVERLOADED` with `Retry-After` while the server is overloaded or its database is away.',
      },
      servers: [{ url: config.PUBLIC_API_URL }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: ['Auth', 'Orders', 'Payments', 'Riders', 'Tracking', 'Restaurants', 'Support', 'Operations', 'Evaluation', 'Simulation', 'Health'].map((name) => ({ name })),
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true } });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    if (req.method === 'GET' && req.url.startsWith('/api/') && await shedRead()) {
      shedTotal.inc({ reason: 'read_backlog' });
      throw overloaded();
    }
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unknown';
    httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
    if (reply.statusCode >= 500) req.log.error({ route, status: reply.statusCode, ms: reply.elapsedTime }, 'request failed');
    else if (route !== '/api/riders/:id/location' || reply.statusCode >= 400) req.log.debug({ method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'request');
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred.';
    let details: Record<string, unknown> = {};
    if (!(err instanceof AppError) && isOverload(err)) {
      shedTotal.inc({ reason: 'database_timeout' });
      req.log.warn({ err: err.message }, 'database saturated');
      err = overloaded();
    }
    if (err instanceof AppError) {
      ({ status, code, message, details } = err);
      for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
    } else if ((err as FastifyError).statusCode && (err as FastifyError).statusCode! < 500) {
      status = (err as FastifyError).statusCode!;
      code = status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
      message = err.message;
    } else if ((err as any).code === '22021') {
      status = 400; code = 'VALIDATION_ERROR'; message = 'The request contains a character that cannot be stored.';
    } else if ((err as any).code === '23505') {
      status = 409; code = 'CONFLICT'; message = 'The request conflicts with existing data.';
    } else if ((err as any).code === '23514') {
      status = 409; code = 'CONSTRAINT_VIOLATION'; message = 'The request would violate a business invariant.';
    }
    if (status >= 500 && status !== 503) req.log.error({ err }, 'unhandled error');
    reply.status(status).send({ error: { code, message, request_id: req.id, details } });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}.`, request_id: req.id, details: {} } });
  });

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(restaurantRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(opsRoutes);
  await app.register(evalRoutes);
  await app.register(simRoutes);

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/', { schema: { hide: true } }, async () => ({ name: 'Tomato Live API', docs: '/docs', health: '/health' }));
  return app;
}
