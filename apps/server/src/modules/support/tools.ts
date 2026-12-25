import { z } from 'zod';
import { pool, one } from '../../db/pool';
import { config } from '../../config';
import { haversine } from '../../lib/geo';
import type { Actor } from '../auth/auth';
import { CANCELLABLE_FROM } from '../orders/state-machine';
import { trackingSnapshot } from '../tracking/routes';
import { classifyOrder } from './data';

/**
 * Read-only support tools. Identity comes from the authenticated actor and the order from the
 * server (resolveOrder), never from the model. The model may repeat that order's id, but any other
 * id is "not found", even one of the same customer: an answer must not mix two orders.
 */
export type ToolCtx = { actor: Actor; orderId: string | null };

/**
 * What support can say about things that are in no order record. The model only names the topic; the
 * sentences are these, so it cannot promise a voucher or a changed address.
 */
export const HELP = {
  refund: "I can't issue refunds in this chat. A paid order is refunded automatically when it is cancelled.",
  food_problem: "I'm sorry about that. I can't check or replace food from this chat, so please tell the restaurant.",
  not_received: "I'm sorry. This is what our records say; if it's wrong, please tell the restaurant.",
  complaint: "I'm sorry to hear that. I can't take complaints in this chat.",
  ingredients: "I don't know the ingredients. If you have an allergy, please ask the restaurant before you eat it.",
  change_address: "The delivery address can't be changed after ordering.",
  change_items: "The items can't be changed after ordering.",
  contact: "I can't share phone numbers in this chat.",
  weather_or_traffic: "I can't see the weather or traffic, only the records of your order.",
  thanks: "You're welcome! Ask me any time about your order.",
  greeting: 'Hello! Ask me where your order is, when it arrives, or about its payment, items or cancellation.',
  other: "I'm not sure I can help with that.",
} as const;
export type HelpTopic = keyof typeof HELP;
const HelpArg = z.strictObject({ topic: z.enum(Object.keys(HELP) as [HelpTopic, ...HelpTopic[]]) });

const TOO_LATE: Record<string, string> = { READY: 'the food is ready', PICKED_UP: 'the rider has the food', DELIVERED: 'it has been delivered', CANCELLED: 'it is already cancelled' };

const OrderArg = z.strictObject({ order_id: z.union([z.uuid(), z.literal(''), z.null()]).optional() });

async function ownedOrder(ctx: ToolCtx, asked?: string | null) {
  const id = ctx.orderId;
  if (!id || (asked && asked.toLowerCase() !== id)) return null;
  const o = await one(`select id, customer_id from orders where id=$1`, [id]);
  if (!o) return null;
  if (ctx.actor.role !== 'ADMIN' && o.customer_id !== ctx.actor.id) return null;
  return o.id as string;
}

const NOT_FOUND = { error: 'ORDER_NOT_FOUND', message: 'No order with that id belongs to this customer.' };

export const TOOL_DEFS = [
  ['list_my_orders', 'List the customer\'s most recent orders. For questions about several orders or their order history.', {}],
  ['get_order_details', 'Order summary: status, payment status, total (paise), restaurant, items, rider name.', { order_id: 'string' }],
  ['get_order_status', 'Current order status and the time of each status change.', { order_id: 'string' }],
  ['get_payment_status', 'Whether payment has succeeded, and when.', { order_id: 'string' }],
  ['get_rider_location', 'Assigned rider location, freshness and distance to the customer. Null when no rider is assigned or the order is finished.', { order_id: 'string' }],
  ['get_dispatch_history', 'Rider-assignment attempts: offers sent, expired, rejected, and attempts with no rider available.', { order_id: 'string' }],
  ['get_delivery_eta', 'Current delivery ETA computed from real locations, with confidence. May be null when there is not enough data.', { order_id: 'string' }],
  ['get_delay_reason', 'Delay classification from real timestamps and dispatch events, with evidence.', { order_id: 'string' }],
  ['get_order_timeline', 'Chronological status history.', { order_id: 'string' }],
  ['get_cancellation_eligibility', 'Whether the customer can cancel this order now, and why.', { order_id: 'string' }],
  ['get_help_info', 'What support can and cannot do about a topic that no order record covers: a refund request, bad, cold, wrong or missing food, an order that never came, a complaint about a person, ingredients or allergies, changing the address or items, phone numbers, weather or traffic, thanks, a greeting. Use "other" for anything else.', { topic: 'string' }],
] as const;

export type ToolName = (typeof TOOL_DEFS)[number][0];

export const openAiTools = TOOL_DEFS.map(([name, description, params]) => ({
  type: 'function' as const,
  function: {
    name, description,
    parameters: 'topic' in params
      ? { type: 'object', properties: { topic: { type: 'string', enum: Object.keys(HELP) } }, required: ['topic'], additionalProperties: false }
      : { type: 'object', properties: Object.fromEntries(Object.keys(params).map((k) => [k, { type: 'string', description: 'Leave out. Only the order being discussed can be looked up.' }])), additionalProperties: false },
  },
}));

export async function runTool(ctx: ToolCtx, name: string, args: unknown): Promise<unknown> {
  if (!TOOL_DEFS.some(([known]) => known === name)) return { error: 'UNKNOWN_TOOL' };
  if (name === 'list_my_orders') {
    const r = await pool.query(
      `select o.id, o.status, o.payment_status, rs.name restaurant, o.created_at from orders o join restaurants rs on rs.id=o.restaurant_id
        where ${ctx.actor.role === 'ADMIN' ? 'true' : 'o.customer_id=$1'} order by o.created_at desc limit 5`,
      ctx.actor.role === 'ADMIN' ? [] : [ctx.actor.id]);
    return { orders: r.rows };
  }
  if (name === 'get_help_info') {
    const help = HelpArg.safeParse(args);
    return help.success ? { topic: help.data.topic, info: HELP[help.data.topic] } : { error: 'INVALID_ARGUMENTS', message: `topic must be one of: ${Object.keys(HELP).join(', ')}` };
  }
  const arg = OrderArg.safeParse(args);
  if (!arg.success) return { error: 'INVALID_ARGUMENTS', message: 'Only order_id (a UUID) is accepted; leave it out for the order being discussed.' };
  const id = await ownedOrder(ctx, arg.data.order_id);
  if (!id) return NOT_FOUND;

  switch (name as ToolName) {
    case 'get_order_details': {
      const s = await trackingSnapshot(id);
      const o = s.order;
      return { order_id: o.id, status: o.status, payment_status: o.payment_status, total_paise: o.total, restaurant: o.restaurant.name, items: o.items?.map((i) => `${i.quantity} x ${i.name}`), rider_name: o.rider?.name ?? null, created_at: o.created_at };
    }
    case 'get_order_status': {
      const o = await one(`select status, created_at, paid_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, cancelled_at, cancel_reason from orders where id=$1`, [id]);
      return { order_id: id, ...o };
    }
    case 'get_payment_status': {
      const o = await one(`select payment_status, paid_at, total from orders where id=$1`, [id]);
      return { order_id: id, payment_status: o.payment_status, succeeded: o.payment_status === 'PAID', paid_at: o.paid_at, amount_paise: o.total };
    }
    case 'get_rider_location': {
      const s = await trackingSnapshot(id);
      if (!s.rider_location) return { order_id: id, rider_assigned: !!s.order.rider_id, location: null, reason: s.order.rider_id ? 'Order is finished or location unavailable.' : 'No rider assigned yet.' };
      const l = s.rider_location;
      const target = s.order.status === 'PICKED_UP' ? s.order.dropoff : s.order.pickup;
      return {
        order_id: id, rider_assigned: true, rider_name: l.name, heading_to: s.order.status === 'PICKED_UP' ? 'customer' : 'restaurant',
        location: { lat: l.lat, lng: l.lng }, last_seen: l.last_seen, location_age_s: Math.round((Date.now() - new Date(l.last_seen).getTime()) / 1000),
        online: l.online, distance_to_next_stop_m: Math.round(haversine(l, target)), distance_to_customer_m: Math.round(haversine(l, s.order.dropoff)),
      };
    }
    case 'get_dispatch_history': {
      const r = await one(`select
          count(*) filter (where status='EXPIRED') expired, count(*) filter (where status='REJECTED') rejected,
          count(*) filter (where status='PENDING') pending, count(*) filter (where status='ACCEPTED') accepted, count(*) total
        from dispatch_offers where order_id=$1`, [id]);
      const nr = await one(`select count(*) n from dispatch_events where order_id=$1 and type='no_rider'`, [id]);
      return { order_id: id, offers: r, no_rider_attempts: nr.n };
    }
    case 'get_delivery_eta': {
      const s = await trackingSnapshot(id);
      return { ...s.eta, status: s.order.status };
    }
    case 'get_delay_reason':
      return classifyOrder(id);
    case 'get_order_timeline': {
      const r = await pool.query(`select from_status, to_status, actor_role, created_at from order_status_history where order_id=$1 order by id`, [id]);
      return { order_id: id, history: r.rows };
    }
    case 'get_cancellation_eligibility': {
      const o = await one(`select status from orders where id=$1`, [id]);
      const allowed = CANCELLABLE_FROM.CUSTOMER.has(o.status);
      return { order_id: id, status: o.status, can_cancel: allowed, reason: allowed ? 'Orders can be cancelled until the restaurant marks them ready.' : `This order can no longer be cancelled, because ${TOO_LATE[o.status]}.` };
    }
    default:
      return { error: 'UNKNOWN_TOOL' };
  }
}

export const offlineSeconds = () => config.RIDER_OFFLINE_AFTER_SECONDS;
