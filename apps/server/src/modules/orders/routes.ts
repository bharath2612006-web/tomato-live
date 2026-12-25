import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool';
import { notFound } from '../../lib/errors';
import { doc, flag, idParams, num, parse } from '../../lib/http';
import { limited } from '../../lib/ratelimit';
import { actorOf, authenticate, requireRole } from '../auth/auth';
import { assertCanView, createOrder, CreateOrderBody, StatusBody, transitionOrder } from './service';
import { loadOrder, ORDER_COLUMNS, ORDER_FROM, serializeOrder } from './serialize';
import { orderTimeline } from './timeline';

const ListQuery = z.object({
  status: z.string().optional().describe('One status, or several separated by commas'),
  limit: num(z.number().int().min(1).max(200)).default(50),
  active: flag.optional().describe('true: only orders not yet delivered or cancelled. false is the same as leaving it out.'),
});
const ORDER_EXAMPLE = { id: '1f0c…', status: 'PLACED', total: 52000, payment_status: 'PENDING', restaurant_id: '…', customer_id: '…', rider_id: null };

export async function orderRoutes(app: FastifyInstance) {
  app.post('/api/orders', {
    preHandler: [authenticate, requireRole('CUSTOMER'), limited('orderCreate')],
    schema: doc({
      tags: ['Orders'], summary: 'Place an order (idempotent)',
      description: 'Requires `Idempotency-Key`. Same key + same payload returns the original 201 response (header `Idempotent-Replayed: true`); same key + different payload returns 409. `restaurant_id` and `items` are required. Items are `[{menu_item_id, quantity}]`, or `{name, quantity}` for something on the menu, charged at menu prices. `delivery_location` is `{lat, lng}` and defaults to the customer\'s saved location; `dropoff`, `drop`, `destination`, `location` and `delivery_lat`/`delivery_lng` mean the same, and camelCase names work. Coordinates under an unknown name are refused. Evaluation mode also accepts no items (the first menu item is used), and `{name, price, quantity}` items or a `total`, charged exactly with no delivery fee. Those amounts are paise; if any of them has decimals, all amounts in the request are read as rupees, and a request that contradicts itself is refused. An order may cost at most 100000000 paise (₹10 lakh). Pay the `total` in the response.',
      body: CreateOrderBody, headers: z.object({ 'idempotency-key': z.string().describe('Any text that is new for each order, such as a UUID. Kept for 24 hours.') }),
      example: { restaurant_id: '3fa85f64-5717-4562-b3fc-2c963f66afa6', items: [{ name: 'Masala dosa', price: 12000, quantity: 2 }], delivery_location: { lat: 12.975, lng: 77.6 } },
      response: { 201: { description: 'Order created, or the original order for a repeated key', example: ORDER_EXAMPLE } },
      errors: {
        400: '`VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REQUIRED` or `ITEMS_REQUIRED`',
        409: '`IDEMPOTENCY_KEY_REUSED`: the key was used with a different payload',
        422: '`RESTAURANT_NOT_FOUND`, `RESTAURANT_CLOSED`, `MENU_ITEM_NOT_FOUND`, `MENU_ITEM_UNAVAILABLE`, `OUT_OF_DELIVERY_AREA`, `ORDER_TOTAL_TOO_LARGE` or `CLIENT_PRICING_DISABLED`',
      },
    }),
  }, async (req, reply) => {
    const actor = actorOf(req);
    const body = parse(CreateOrderBody, req.body);
    const key = req.headers['idempotency-key'];
    const res = await createOrder(actor.id, body, Array.isArray(key) ? key[0] : key);
    if (res.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(res.status);
    return res.body;
  });

  app.get('/api/orders', {
    preHandler: [authenticate, limited('orderReads')],
    schema: doc({ tags: ['Orders'], summary: 'List my orders (customer: own; restaurant: theirs; rider: assigned; admin: all)', querystring: ListQuery }),
  }, async (req) => {
    const a = actorOf(req);
    const q = parse(ListQuery, req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    if (a.role === 'CUSTOMER') { params.push(a.id); where.push(`o.customer_id = $${params.length}`); }
    if (a.role === 'RESTAURANT') { params.push(a.id); where.push(`o.restaurant_id = $${params.length}`); }
    if (a.role === 'RIDER') { params.push(a.id); where.push(`o.rider_id = $${params.length}`); }
    if (q.status) { params.push(q.status.toUpperCase().split(',')); where.push(`o.status = any($${params.length}::text[])`); }
    if (q.active) where.push(`o.status not in ('DELIVERED','CANCELLED')`);
    params.push(q.limit);
    const r = await pool.query(`select ${ORDER_COLUMNS} from ${ORDER_FROM} ${where.length ? 'where ' + where.join(' and ') : ''} order by o.created_at desc limit $${params.length}`, params);
    const ids = r.rows.map((x) => x.id);
    const items = ids.length ? (await pool.query(`select * from order_items where order_id = any($1::uuid[])`, [ids])).rows : [];
    return { orders: r.rows.map((row) => serializeOrder(row, items.filter((i) => i.order_id === row.id))) };
  });

  app.get('/api/orders/:id', {
    preHandler: [authenticate, limited('orderReads')],
    schema: doc({ tags: ['Orders'], summary: 'Get an order', params: idParams, description: 'For its customer, restaurant and assigned rider, and administrators. `total` is in paise.', response: { 200: { description: 'Order', example: ORDER_EXAMPLE } } }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    await assertCanView(actorOf(req), id);
    const o = await loadOrder(pool, id);
    if (!o) throw notFound('Order');
    return o;
  });

  app.get('/api/orders/:id/timeline', {
    preHandler: [authenticate, limited('orderReads')],
    schema: doc({ tags: ['Orders'], summary: 'Status history and dispatch events of an order', params: idParams }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    const a = actorOf(req);
    await assertCanView(a, id);
    return orderTimeline(id, { includeDispatch: a.role === 'ADMIN' || a.role === 'RESTAURANT' || a.role === 'CUSTOMER' });
  });

  app.post('/api/orders/:id/status', {
    preHandler: [authenticate, limited('orderStatus')],
    schema: doc({
      tags: ['Orders'], summary: 'Transition order status',
      description: 'Body `{"status": "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED", "reason"?}`. Restaurant: ACCEPTED (requires PAID), READY. Assigned rider: PICKED_UP, DELIVERED. Cancellation: customer from PLACED/ACCEPTED, restaurant until pickup, admin any non-terminal; the system cancels and refunds an order that finds no rider in time. Illegal transitions return 409 `INVALID_ORDER_TRANSITION`. Repeating the current status is an idempotent no-op (200).',
      params: idParams, body: StatusBody, example: { status: 'ACCEPTED' },
      response: { 200: { description: 'The order; `changed` is false for a repeated request', example: { ...ORDER_EXAMPLE, status: 'ACCEPTED', payment_status: 'PAID', changed: true } } },
      errors: {
        403: '`FORBIDDEN` or `NOT_ASSIGNED_RIDER`',
        409: '`INVALID_ORDER_TRANSITION`, `ORDER_TERMINAL`, `PAYMENT_REQUIRED`, `RIDER_NOT_ASSIGNED` or `CANCELLATION_NOT_ALLOWED`',
      },
    }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(StatusBody, req.body);
    const res = await transitionOrder(actorOf(req), id, body.status, body.reason);
    return { ...res.order, changed: res.changed };
  });
}
