import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { one } from '../../db/pool';
import { AppError, notFound } from '../../lib/errors';
import { doc, parse } from '../../lib/http';
import { rateLimit } from '../../lib/ratelimit';
import { config } from '../../config';
import { actorOf, authenticate, requireRole } from '../auth/auth';
import { handleWebhook, sendMockWebhook, WebhookEvent } from './service';

const MockCheckout = z.object({ order_id: z.uuid(), outcome: z.enum(['succeeded', 'failed']).default('succeeded') });
const Scenario = z.object({ order_id: z.uuid() });

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    schema: doc({
      tags: ['Payments'], summary: 'Payment provider webhook (signed)', auth: false, body: WebhookEvent,
      description: 'Header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, computed over the exact raw bytes. Tolerance ±300s. Responses: 200 applied; 400 malformed/missing signature or payload; 401 INVALID_SIGNATURE / STALE_TIMESTAMP; 409 DUPLICATE_EVENT (replayed event id, no side effects) or PAYMENT_ALREADY_PROCESSED (different event id for an already-paid order, no side effects); 422 AMOUNT_MISMATCH / ORDER_NOT_FOUND.',
      headers: z.object({ 'x-signature': z.string() }),
    }),
  }, async (req, reply) => {
    await rateLimit(req, 'webhook');
    const sig = req.headers['x-signature'];
    const res = await handleWebhook(req.rawBody, req.body, Array.isArray(sig) ? sig[0] : sig, req.ip);
    reply.code(res.status);
    return res.body;
  });

  if (!config.MOCK_PAYMENTS_ENABLED) return;

  app.post('/api/payments/mock/checkout', {
    preHandler: [authenticate, requireRole('CUSTOMER', 'ADMIN')],
    schema: doc({ tags: ['Payments'], summary: 'Mock provider: pay for an order (sends a signed webhook to /api/payments/webhook)', body: MockCheckout }),
  }, async (req) => {
    const a = actorOf(req);
    const body = parse(MockCheckout, req.body);
    const o = await one(`select id, total, customer_id from orders where id=$1`, [body.order_id]);
    if (!o || (a.role === 'CUSTOMER' && o.customer_id !== a.id)) throw notFound('Order');
    const res = await sendMockWebhook({ orderId: o.id, amount: o.total, type: body.outcome === 'failed' ? 'payment.failed' : 'payment.succeeded' });
    return { webhook_status: res.status, webhook_response: res.body, event_id: res.event_id };
  });

  app.post('/api/payments/mock/security-scenarios', {
    preHandler: [authenticate, requireRole('CUSTOMER', 'ADMIN')],
    schema: doc({ tags: ['Payments'], summary: 'Run forged / stale / valid / replay / different-event-id webhooks against an order and report each response', body: Scenario }),
  }, async (req) => {
    const a = actorOf(req);
    const body = parse(Scenario, req.body);
    const o = await one(`select id, total, customer_id from orders where id=$1`, [body.order_id]);
    if (!o || (a.role === 'CUSTOMER' && o.customer_id !== a.id)) throw notFound('Order');
    const results: Array<{ scenario: string; expected: string; status: number; code?: string }> = [];
    const run = async (scenario: string, expected: string, p: Parameters<typeof sendMockWebhook>[0]) => {
      const r = await sendMockWebhook(p);
      results.push({ scenario, expected, status: r.status, code: (r.body as any)?.error?.code ?? (r.status === 200 ? 'APPLIED' : undefined) });
      return r;
    };
    await run('forged signature', '401 INVALID_SIGNATURE', { orderId: o.id, amount: o.total, tamper: 'forged' });
    await run('stale timestamp', '401 STALE_TIMESTAMP', { orderId: o.id, amount: o.total, tamper: 'stale' });
    await run('wrong amount', '422 AMOUNT_MISMATCH', { orderId: o.id, amount: o.total + 1 });
    const valid = await run('valid event', '200 APPLIED (or 409 if already paid)', { orderId: o.id, amount: o.total });
    await run('replayed event id', '409 DUPLICATE_EVENT', { orderId: o.id, amount: o.total, eventId: valid.event_id });
    await run('new event id, already paid', '409 PAYMENT_ALREADY_PROCESSED', { orderId: o.id, amount: o.total });
    if (results.some((r) => r.status >= 500)) throw new AppError(500, 'SCENARIO_FAILED', 'Webhook endpoint errored.', { results });
    return { order_id: o.id, results };
  });
}
