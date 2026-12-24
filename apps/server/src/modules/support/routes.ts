import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool';
import { doc, parse } from '../../lib/http';
import { rateLimit } from '../../lib/ratelimit';
import { actorOf, authenticate, requireRole } from '../auth/auth';
import { askSupport } from './service';

export const AskBody = z.preprocess(
  (v: any) => (v && typeof v === 'object' ? { question: v.question ?? v.message ?? v.query, order_id: v.order_id ?? v.orderId } : v),
  z.object({ question: z.string().trim().min(1).max(1000), order_id: z.uuid().optional() }),
);

export async function supportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', {
    preHandler: [authenticate, requireRole('CUSTOMER', 'ADMIN')],
    schema: doc({
      tags: ['Support'], summary: 'Ask support about an order (grounded in tool calls)', body: AskBody,
      description: 'Uses LLM tool calling when configured (OpenAI-compatible), otherwise a deterministic responder over the same read-only tools (`mode: "deterministic"`). `facts` are copied from tool results, never from model text. Defaults to the customer\'s most recent active order. `message` or `query` also work for `question`.',
      errors: { 404: '`NOT_FOUND`: no such order on this account', 429: '`RATE_LIMITED`: wait `Retry-After` seconds' },
      response: { 200: { description: 'Answer', example: { answer: 'Your order is ready at the restaurant and we are assigning the nearest available rider.', mode: 'deterministic', order_id: '…', facts: { status: 'READY' }, tool_calls: [{ name: 'get_order_status', args: {} }], validation: { passed: true, issues: [] } } } },
    }),
  }, async (req) => {
    const a = actorOf(req);
    await rateLimit(req, 'support');
    const body = parse(AskBody, req.body);
    return askSupport(a, body.question, body.order_id);
  });

  app.get('/api/support/history', {
    preHandler: [authenticate, requireRole('CUSTOMER')],
    schema: doc({ tags: ['Support'], summary: 'My recent support conversations' }),
  }, async (req) => {
    const a = actorOf(req);
    const r = await pool.query(`select id, order_id, question, answer, mode, created_at from support_conversations where customer_id=$1 order by created_at desc limit 30`, [a.id]);
    return { conversations: r.rows };
  });
}
