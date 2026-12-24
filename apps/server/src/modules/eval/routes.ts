import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { doc, parse } from '../../lib/http';
import { rateLimit } from '../../lib/ratelimit';
import { config } from '../../config';
import { createActors } from './actors';

const ActorsBody = z.object({
  riders: z.coerce.number().int().min(0).max(1000).default(0),
  restaurants: z.coerce.number().int().min(0).max(200).default(0),
  customers: z.coerce.number().int().min(0).max(2000).default(0),
  near: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }).default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.coerce.number().int().min(1).max(10).default(2),
  radius_m: z.coerce.number().int().min(100).max(20000).optional(),
});

export async function evalRoutes(app: FastifyInstance) {
  if (!config.ENABLE_EVAL_ENDPOINTS) return;
  app.post('/api/eval/actors', {
    schema: doc({
      tags: ['Evaluation'], summary: 'Create test actors near a point (ENABLE_EVAL_ENDPOINTS=true)', auth: false, body: ActorsBody,
      description: 'Creates riders (online, with a fresh location within ~2 km), restaurants (with a small menu) and customers (with a saved delivery location). Tokens are JWTs usable as `Authorization: Bearer <token>`.',
      errors: { 429: '`RATE_LIMITED`: wait `Retry-After` seconds' },
      response: { 201: { description: 'Actors', example: { riders: [{ id: '…', token: 'eyJ…', capacity: 2 }], restaurants: [{ id: '…', token: 'eyJ…' }], customers: [{ id: '…', token: 'eyJ…' }] } } },
    }),
  }, async (req, reply) => {
    await rateLimit(req, 'evalActors');
    const body = parse(ActorsBody, req.body);
    const out = await createActors({ ...body, tag: 'eval' });
    reply.code(201);
    return out;
  });
}
