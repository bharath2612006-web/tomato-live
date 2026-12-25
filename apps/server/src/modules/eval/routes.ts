import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { doc, Lat, Lng, num, parse } from '../../lib/http';
import { limited } from '../../lib/ratelimit';
import { config } from '../../config';
import { createActors } from './actors';

const ActorsBody = z.object({
  riders: num(z.number().int().min(0).max(1000)).default(0),
  restaurants: num(z.number().int().min(0).max(200)).default(0),
  customers: num(z.number().int().min(0).max(2000)).default(0),
  near: z.object({ lat: Lat, lng: Lng }).default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: num(z.number().int().min(1).max(10)).default(2),
  radius_m: num(z.number().int().min(100).max(20000)).optional(),
});

export async function evalRoutes(app: FastifyInstance) {
  if (!config.ENABLE_EVAL_ENDPOINTS) return;
  app.post('/api/eval/actors', {
    preHandler: limited('evalActors'),
    schema: doc({
      tags: ['Evaluation'], summary: 'Create test actors near a point (ENABLE_EVAL_ENDPOINTS=true)', auth: false, body: ActorsBody,
      description: 'Creates restaurants at `near` (within 150 m, with a small menu), and riders (online, with a fresh location) and customers (with a saved delivery location) within 2 km of it. Optional `radius_m` spreads all three over that radius instead. Tokens are JWTs usable as `Authorization: Bearer <token>`. The route exists only with the setting above; otherwise 404.',
      example: { riders: 100, restaurants: 10, customers: 200, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
      response: { 201: { description: 'Actors', example: { riders: [{ id: '…', token: 'eyJ…', capacity: 2 }], restaurants: [{ id: '…', token: 'eyJ…' }], customers: [{ id: '…', token: 'eyJ…' }] } } },
    }),
  }, async (req, reply) => {
    const body = parse(ActorsBody, req.body);
    const out = await createActors({ ...body, tag: 'eval' });
    reply.code(201);
    return out;
  });
}
