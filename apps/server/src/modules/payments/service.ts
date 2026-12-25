import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { pool, withTx } from '../../db/pool';
import { AppError } from '../../lib/errors';
import { emit } from '../../lib/outbox';
import { webhookResults } from '../../lib/metrics';
import { config } from '../../config';
import { sign, verifySignature } from './signature';

export const WebhookEvent = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.uuid(),
    amount: z.number().int().positive().max(2_147_483_647), // paise; what the integer columns hold
    currency: z.string().max(10).optional().describe('If sent, it must be the currency of the order (INR)'),
  }),
});

async function reject(reason: string, ip: string, eventId?: string) {
  webhookResults.inc({ outcome: reason });
  await pool.query(`insert into payment_rejections(event_id, reason, remote_ip) values ($1,$2,$3)`, [eventId ?? null, reason, ip]).catch(() => undefined);
}

export async function handleWebhook(raw: Buffer | undefined, parsed: unknown, sigHeader: string | undefined, ip: string) {
  if (!raw) throw new AppError(400, 'INVALID_BODY', 'Webhook body must be JSON.');
  const sig = verifySignature(sigHeader, raw, config.WEBHOOK_SECRET, config.WEBHOOK_TOLERANCE_SECONDS);
  if (!sig.ok) {
    await reject(sig.reason, ip);
    const status = sig.reason === 'MALFORMED_SIGNATURE' || sig.reason === 'MISSING_SIGNATURE' ? 400 : 401;
    const msg = {
      MISSING_SIGNATURE: 'X-Signature header is required.',
      MALFORMED_SIGNATURE: 'X-Signature must look like t=<unix>,v1=<hex>.',
      INVALID_SIGNATURE: 'Signature verification failed.',
      STALE_TIMESTAMP: `Signature timestamp is outside the ${config.WEBHOOK_TOLERANCE_SECONDS}s tolerance window.`,
    }[sig.reason];
    throw new AppError(status, sig.reason, msg);
  }

  const ev = WebhookEvent.safeParse(parsed);
  if (!ev.success) {
    await reject('INVALID_PAYLOAD', ip);
    throw new AppError(400, 'INVALID_PAYLOAD', 'Webhook payload is invalid.', { issues: ev.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  const e = ev.data;
  if (e.type !== 'payment.succeeded' && e.type !== 'payment.failed') {
    await reject('UNSUPPORTED_EVENT_TYPE', ip, e.id);
    throw new AppError(400, 'UNSUPPORTED_EVENT_TYPE', `Event type ${e.type} is not handled.`);
  }

  try {
    const res = await withTx(async (tx) => {
      // Replay protection: the event id is claimed in the same transaction as
      // its side effects. A concurrent duplicate blocks here and then sees the
      // committed id (409). If this transaction rolls back (e.g. amount
      // mismatch) the id is released, so an invalid event never blocks a valid one.
      const claimed = await tx.query(
        `insert into payment_events(id, type, order_id, amount, outcome) values ($1,$2,$3,$4,'PROCESSING') on conflict (id) do nothing returning id`,
        [e.id, e.type, e.data.order_id, e.data.amount],
      );
      if (!claimed.rowCount) throw new AppError(409, 'DUPLICATE_EVENT', 'This event has already been processed (replay rejected).', { event_id: e.id });

      const o = (await tx.query(`select id, status, payment_status, total, currency, customer_id, restaurant_id from orders where id=$1 for update`, [e.data.order_id])).rows[0];
      if (!o) throw new AppError(422, 'ORDER_NOT_FOUND', 'Order referenced by the event does not exist.');

      if (e.data.currency != null && e.data.currency.toUpperCase() !== o.currency) {
        throw new AppError(422, 'CURRENCY_MISMATCH', 'Payment currency does not match the order.', { expected: o.currency, received: e.data.currency });
      }
      if (e.type === 'payment.failed') {
        if (o.payment_status === 'PENDING') {
          await tx.query(`update orders set payment_status='FAILED', updated_at=now() where id=$1`, [o.id]);
          await emit(tx, { type: 'payment.failed', order_id: o.id, customer_id: o.customer_id, restaurant_id: o.restaurant_id });
        }
        await tx.query(`update payment_events set outcome='RECORDED' where id=$1`, [e.id]);
        return { status: 200, body: { received: true, event_id: e.id, order_id: o.id, payment_status: o.payment_status === 'PENDING' ? 'FAILED' : o.payment_status } };
      }

      if (e.data.amount !== o.total) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match the order total.', { expected: o.total, received: e.data.amount });
      }
      if (o.payment_status === 'PAID' || o.payment_status === 'REFUNDED') {
        // A *different* event id for an already-paid order: record it, no side effects.
        await tx.query(`update payment_events set outcome='IGNORED_ALREADY_PAID' where id=$1`, [e.id]);
        return { status: 409, body: null, code: 'PAYMENT_ALREADY_PROCESSED' } as const;
      }
      if (o.status === 'CANCELLED') {
        // The customer cancelled while paying. The money has moved, so refusing the event would lose
        // track of it: record the payment as refunded and leave the order cancelled.
        await tx.query(`insert into payments(order_id, provider_event_id, amount, status) values ($1,$2,$3,'REFUNDED')`, [o.id, e.id, e.data.amount]);
        await tx.query(`update orders set payment_status='REFUNDED', paid_at=clock_timestamp(), updated_at=clock_timestamp() where id=$1`, [o.id]);
        await tx.query(`update payment_events set outcome='REFUNDED_ORDER_CANCELLED' where id=$1`, [e.id]);
        await emit(tx, { type: 'payment.refunded', order_id: o.id, customer_id: o.customer_id, restaurant_id: o.restaurant_id, data: { amount: e.data.amount, event_id: e.id, reason: 'order_cancelled' } });
        return { status: 200, body: { received: true, event_id: e.id, order_id: o.id, payment_status: 'REFUNDED' } };
      }
      await tx.query(`insert into payments(order_id, provider_event_id, amount, status) values ($1,$2,$3,'SUCCEEDED')`, [o.id, e.id, e.data.amount]);
      await tx.query(`update orders set payment_status='PAID', paid_at=clock_timestamp(), updated_at=clock_timestamp() where id=$1`, [o.id]);
      await tx.query(`update payment_events set outcome='APPLIED' where id=$1`, [e.id]);
      await emit(tx, { type: 'payment.succeeded', order_id: o.id, customer_id: o.customer_id, restaurant_id: o.restaurant_id, data: { amount: e.data.amount, event_id: e.id } });
      return { status: 200, body: { received: true, event_id: e.id, order_id: o.id, payment_status: 'PAID' } };
    });
    if ('code' in res && res.code) {
      webhookResults.inc({ outcome: 'ALREADY_PAID' });
      throw new AppError(409, res.code, 'Order is already paid; this event had no effect.', { event_id: e.id });
    }
    webhookResults.inc({ outcome: res.body?.payment_status === 'REFUNDED' ? 'REFUNDED' : 'APPLIED' });
    return res;
  } catch (err) {
    if (err instanceof AppError && err.code !== 'PAYMENT_ALREADY_PROCESSED') await reject(err.code, ip, e.id);
    throw err;
  }
}

/** Local mock provider: builds a correctly signed event and POSTs it to the real webhook endpoint. */
export async function sendMockWebhook(o: { orderId: string; amount: number; type?: string; eventId?: string; tamper?: 'forged' | 'stale' | 'none' }) {
  const body = JSON.stringify({ id: o.eventId ?? `evt_${randomBytes(12).toString('hex')}`, type: o.type ?? 'payment.succeeded', data: { order_id: o.orderId, amount: o.amount } });
  const t = o.tamper === 'stale' ? Math.floor(Date.now() / 1000) - config.WEBHOOK_TOLERANCE_SECONDS - 60 : undefined;
  const secret = o.tamper === 'forged' ? 'whsec_attacker_guess' : config.WEBHOOK_SECRET;
  const res = await fetch(`${config.API_URL}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sign(secret, body, t) },
    body,
  });
  return { status: res.status, body: await res.json().catch(() => null), event_id: JSON.parse(body).id as string };
}
