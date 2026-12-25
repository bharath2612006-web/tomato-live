import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, one, withTx, type Tx } from '../../db/pool';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { emit, audit } from '../../lib/outbox';
import { haversine, zoneOf } from '../../lib/geo';
import { config } from '../../config';
import type { Actor } from '../auth/auth';
import { checkTransition, timestampColumn, type OrderStatus, ORDER_STATUSES } from './state-machine';
import { loadOrder } from './serialize';
import { closePendingOffers, releaseAssignment } from '../dispatch/capacity';
import type { CreateOrderInput } from './body';
export { CreateOrderBody } from './body';

export const DELIVERY_FEE = 3000;          // ₹30.00 in paise
const MAX_DELIVERY_DISTANCE_M = 20_000;
/** ₹10 lakh in paise. 30 lines of 50 at the highest price would not fit the integer columns, and no payment could match. */
const MAX_ORDER_TOTAL = 100_000_000;

/** Stable JSON (sorted keys) so equivalent payloads hash identically. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().filter((k) => (v as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}
export const requestHash = (body: CreateOrderInput) => createHash('sha256').update(stable(body)).digest('hex');

type Created = { status: number; body: any; replayed: boolean };

export async function createOrder(customerId: string, body: CreateOrderInput, idemKey: string | undefined): Promise<Created> {
  if (!idemKey && config.IDEMPOTENCY_KEY_REQUIRED) {
    throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required for POST /api/orders.');
  }
  if (idemKey && (idemKey.length > 255 || idemKey.length < 1)) throw badRequest('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 1-255 characters.');
  const hash = requestHash(body);

  return withTx(async (tx) => {
    if (idemKey) {
      await tx.query(`delete from idempotency_keys where customer_id=$1 and operation='order.create' and key=$2 and expires_at < now()`, [customerId, idemKey]);
      // Concurrent requests with the same key block here on the primary key
      // until the first transaction commits (then DO NOTHING) or aborts (then
      // this insert wins). The key and the order commit atomically, so a
      // failed attempt never poisons the key.
      const ins = await tx.query(
        `insert into idempotency_keys(customer_id, operation, key, request_hash, response_status, response_body)
         values ($1,'order.create',$2,$3,0,'{}') on conflict do nothing returning key`,
        [customerId, idemKey, hash],
      );
      if (!ins.rowCount) {
        const prev = await one(`select request_hash, response_status, response_body from idempotency_keys where customer_id=$1 and operation='order.create' and key=$2`, [customerId, idemKey], tx);
        if (!prev) throw conflict('IDEMPOTENCY_RETRY', 'Concurrent request with this key is being retried; try again.');
        if (prev.request_hash !== hash) {
          throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request payload.');
        }
        return { status: prev.response_status, body: prev.response_body, replayed: true };
      }
    }

    const order = await insertOrder(tx, customerId, body);
    if (idemKey) {
      await tx.query(
        `update idempotency_keys set response_status=201, response_body=$3, order_id=$4 where customer_id=$1 and operation='order.create' and key=$2`,
        [customerId, idemKey, JSON.stringify(order), order.id],
      );
    }
    return { status: 201, body: order, replayed: false };
  });
}

type Line = { menu_item_id: string | null; name: string; unit_price: number; quantity: number };

/**
 * Menu items are always priced server-side. Client-declared prices (a `total`, or `{name, price}`
 * lines) exist only so an external evaluator can pay exactly what it ordered, hence no delivery fee
 * on top; they are refused unless eval mode is on.
 */
async function priceItems(tx: Tx, restaurantId: string, body: CreateOrderInput): Promise<{ lines: Line[]; deliveryFee: number }> {
  const items = body.items ?? [];
  const ids = items.flatMap((i) => i.menu_item_id ?? []);
  const names = items.filter((i) => !i.menu_item_id).map((i) => i.name!.toLowerCase());
  const menu = items.length
    ? (await tx.query(`select id, name, price, available from menu_items where restaurant_id=$1 and (id = any($2::uuid[]) or lower(name) = any($3::text[])) order by sort_order`, [restaurantId, ids, names])).rows
    : [];
  const found = items.map((i) => (i.menu_item_id
    ? menu.find((m) => m.id === i.menu_item_id)
    : i.price == null ? menu.find((m) => m.name.toLowerCase() === i.name!.toLowerCase()) : undefined));

  const unpriced = items.filter((i, n) => !i.menu_item_id && i.price == null && !found[n]);
  const totalOnly = body.total != null && (!items.length || unpriced.length > 0);
  if ((totalOnly || items.some((i) => !i.menu_item_id && i.price != null)) && !config.ENABLE_EVAL_ENDPOINTS) {
    throw new AppError(422, 'CLIENT_PRICING_DISABLED', 'Prices come from the restaurant menu; order by menu_item_id.');
  }
  if (!items.length && !config.ENABLE_EVAL_ENDPOINTS) {
    throw badRequest('ITEMS_REQUIRED', 'Provide the items to order, for example [{"menu_item_id": "…", "quantity": 1}].');
  }
  if (totalOnly) {
    // One open-amount line; the total is exactly what was requested.
    const name = items.map((i, n) => `${i.quantity} x ${i.name ?? found[n]?.name ?? i.menu_item_id}`).join(', ') || 'Quick order';
    return { lines: [{ menu_item_id: null, name, unit_price: body.total!, quantity: 1 }], deliveryFee: 0 };
  }
  if (unpriced.length && !config.ENABLE_EVAL_ENDPOINTS) {
    throw new AppError(422, 'MENU_ITEM_NOT_FOUND', `Not on this restaurant's menu: ${unpriced.map((i) => i.name).join(', ')}.`);
  }
  // Eval mode only: the brief leaves items undefined, so no items, or an unlisted one without a price, uses the first menu item's price.
  const first = !items.length || unpriced.length
    ? await one(`select id, name, price from menu_items where restaurant_id=$1 and available order by sort_order, name limit 1`, [restaurantId], tx)
    : undefined;
  if (!first && (!items.length || unpriced.length)) throw badRequest('ITEMS_REQUIRED', 'Provide priced items for this order.');
  if (!items.length) return { lines: [{ menu_item_id: first.id, name: first.name, unit_price: first.price, quantity: 1 }], deliveryFee: DELIVERY_FEE };
  const lines = items.map((i, n): Line => {
    const m = found[n];
    if (m && !m.available) throw new AppError(422, 'MENU_ITEM_UNAVAILABLE', `${m.name} is currently unavailable.`);
    if (m) return { menu_item_id: m.id, name: m.name, unit_price: m.price, quantity: i.quantity };
    if (i.menu_item_id) throw new AppError(422, 'MENU_ITEM_NOT_FOUND', `Menu item ${i.menu_item_id} does not belong to this restaurant.`);
    return { menu_item_id: null, name: i.name!, unit_price: i.price ?? first.price, quantity: i.quantity };
  });
  return { lines, deliveryFee: items.every((i) => !i.menu_item_id && i.price != null) ? 0 : DELIVERY_FEE };
}

async function insertOrder(tx: Tx, customerId: string, body: CreateOrderInput) {
  const rest = await one(
    `select id, name, is_open, ST_Y(location::geometry) lat, ST_X(location::geometry) lng from restaurants where id=$1`,
    [body.restaurant_id], tx,
  );
  if (!rest) throw new AppError(422, 'RESTAURANT_NOT_FOUND', 'Restaurant does not exist.');
  if (!rest.is_open) throw new AppError(422, 'RESTAURANT_CLOSED', 'Restaurant is not accepting orders.');

  const cust = await one(`select address, ST_Y(location::geometry) lat, ST_X(location::geometry) lng from customers where id=$1`, [customerId], tx);
  if (!cust) throw notFound('Customer');
  const drop = body.delivery_location ?? (cust.lat != null ? { lat: cust.lat, lng: cust.lng } : undefined);
  if (!drop) throw badRequest('DELIVERY_LOCATION_REQUIRED', 'Provide delivery_location {lat,lng} or save an address on your profile.');
  const dist = haversine({ lat: rest.lat, lng: rest.lng }, drop);
  if (dist > MAX_DELIVERY_DISTANCE_M) throw new AppError(422, 'OUT_OF_DELIVERY_AREA', `Delivery location is ${(dist / 1000).toFixed(1)} km away; maximum is ${MAX_DELIVERY_DISTANCE_M / 1000} km.`);

  const { lines, deliveryFee } = await priceItems(tx, rest.id, body);
  const subtotal = lines.reduce((s, l) => s + l.unit_price * l.quantity, 0);
  const total = subtotal + deliveryFee;
  if (total > MAX_ORDER_TOTAL) throw new AppError(422, 'ORDER_TOTAL_TOO_LARGE', `An order may cost at most ${MAX_ORDER_TOTAL} paise.`, { total, maximum: MAX_ORDER_TOTAL });

  const o = await one(
    `insert into orders(customer_id, restaurant_id, subtotal, delivery_fee, total, pickup_location, dropoff_location, dropoff_address, notes, zone)
     values ($1,$2,$3,$4,$5,
       ST_SetSRID(ST_MakePoint($6,$7),4326)::geography,
       ST_SetSRID(ST_MakePoint($8,$9),4326)::geography, $10, $11, $12)
     returning id`,
    [customerId, rest.id, subtotal, deliveryFee, total, rest.lng, rest.lat, drop.lng, drop.lat, body.delivery_address ?? cust.address ?? null, body.notes ?? null, zoneOf({ lat: rest.lat, lng: rest.lng })],
    tx,
  );
  for (const l of lines) {
    await tx.query(`insert into order_items(order_id, menu_item_id, name, unit_price, quantity) values ($1,$2,$3,$4,$5)`, [o.id, l.menu_item_id, l.name, l.unit_price, l.quantity]);
  }
  await tx.query(`insert into order_status_history(order_id, from_status, to_status, actor_role, actor_id) values ($1,null,'PLACED','CUSTOMER',$2)`, [o.id, customerId]);
  await emit(tx, { type: 'order.created', order_id: o.id, customer_id: customerId, restaurant_id: rest.id, data: { status: 'PLACED', total } });
  return (await loadOrder(tx, o.id))!;
}

/** Can this actor see this order? Unrelated actors get 404 (no existence leak). */
export async function assertCanView(actor: Actor, orderId: string, db = pool) {
  const o = await one(`select id, customer_id, restaurant_id, rider_id from orders where id=$1`, [orderId], db);
  if (!o) throw notFound('Order');
  if (actor.role === 'ADMIN') return o;
  if (actor.role === 'CUSTOMER' && o.customer_id === actor.id) return o;
  if (actor.role === 'RESTAURANT' && o.restaurant_id === actor.id) return o;
  if (actor.role === 'RIDER') {
    if (o.rider_id === actor.id) return o;
    const offered = await one(`select 1 from dispatch_offers where order_id=$1 and rider_id=$2 and status='PENDING'`, [orderId, actor.id], db);
    if (offered) return o;
  }
  throw notFound('Order');
}

export const StatusBody = z.preprocess(
  (v: any) => (v && typeof v === 'object' ? { ...v, status: typeof v.status === 'string' ? v.status.toUpperCase().replace(/[\s-]/g, '_') : v.status } : v),
  z.object({ status: z.enum(ORDER_STATUSES), reason: z.string().max(300).optional() }),
);

type LockedOrder = { id: string; status: OrderStatus; payment_status: string; customer_id: string; restaurant_id: string; rider_id: string | null };
/** SYSTEM is the worker ending an order nobody can deliver; it is never a login. */
type By = { role: Actor['role'] | 'SYSTEM'; id: string | null };

/** Writes an already-checked transition and everything that belongs to it. The caller holds the order row lock. */
export async function applyTransition(tx: Tx, o: LockedOrder, to: OrderStatus, by: By, reason?: string) {
  const col = timestampColumn[to];
  const sets = [`status = $2`, `updated_at = clock_timestamp()`];
  if (col) sets.push(`${col} = clock_timestamp()`);
  if (to === 'READY') sets.push(`next_dispatch_at = clock_timestamp()`, `waiting_since = clock_timestamp()`, `dispatch_attempts = 0`);
  if (to === 'CANCELLED') sets.push(`cancel_reason = $3`, `cancelled_by = $4`, `next_dispatch_at = null`);
  await tx.query(`update orders set ${sets.join(', ')} where id = $1`, to === 'CANCELLED' ? [o.id, to, reason ?? null, by.role] : [o.id, to]);
  await tx.query(
    `insert into order_status_history(order_id, from_status, to_status, actor_role, actor_id, reason) values ($1,$2,$3,$4,$5,$6)`,
    [o.id, o.status, to, by.role, by.id, reason ?? null],
  );

  if (to === 'DELIVERED') await releaseAssignment(tx, o.id, 'COMPLETED');
  if (to === 'CANCELLED') {
    const closed = await closePendingOffers(tx, o.id, 'CANCELLED');
    for (const c of closed) await emit(tx, { type: 'offer.cancelled', order_id: o.id, rider_id: c.rider_id, data: { offer_id: c.id } });
    await releaseAssignment(tx, o.id, 'CANCELLED');
    if (o.payment_status === 'PAID') {
      await tx.query(`update orders set payment_status='REFUNDED' where id=$1`, [o.id]);
      await tx.query(`update payments set status='REFUNDED' where order_id=$1`, [o.id]);
    }
  }
  if (by.role === 'ADMIN') await audit(tx, { actorId: by.id, actorRole: by.role, action: `order.${to.toLowerCase()}`, entity: 'order', entityId: o.id, details: { from: o.status, reason } });

  await emit(tx, {
    type: to === 'READY' ? 'order.ready' : to === 'DELIVERED' ? 'order.delivered' : to === 'CANCELLED' ? 'order.cancelled' : 'order.status',
    order_id: o.id, customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id ?? undefined,
    data: { from: o.status, status: to, by: by.role, reason },
  });
}

export async function transitionOrder(actor: Actor, orderId: string, to: OrderStatus, reason?: string) {
  await assertCanView(actor, orderId);
  return withTx(async (tx) => {
    const o = await one(`select id, status, payment_status, customer_id, restaurant_id, rider_id from orders where id=$1 for update`, [orderId], tx);
    if (!o) throw notFound('Order');
    const verdict = checkTransition(o, to, actor);
    if (!verdict.ok) throw new AppError(verdict.http, verdict.code, verdict.message, { from: o.status, to });
    if (verdict.noop) return { order: (await loadOrder(tx, orderId))!, changed: false };

    await applyTransition(tx, o as LockedOrder, to, actor, reason);
    return { order: (await loadOrder(tx, orderId))!, changed: true };
  });
}
