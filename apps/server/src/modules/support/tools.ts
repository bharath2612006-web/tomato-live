import { z } from 'zod';
import { pool, one } from '../../db/pool';
import { config } from '../../config';
import { haversine } from '../../lib/geo';
import type { Actor } from '../auth/auth';
import { DELIVERY_FEE } from '../orders/service';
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
  goodbye: 'Goodbye! Ask me any time about your order.',
  about: "I'm the Tomato Live support assistant, an automatic one and not a person. I look things up in your order's own records.",
  what_i_can_do: 'I can tell you where your order is, when it should arrive, why it is late, whether the payment went through, who your rider is, what you ordered and whether you can still cancel. I can also suggest dishes from our restaurants.',
  how_to_order: 'Choose a restaurant, add dishes to the cart, set where to deliver, then place the order and pay. The restaurant starts after the payment has succeeded.',
  how_to_pay: 'You pay when you place the order. Payments on this demo site are simulated, so no real card, UPI or cash is used.',
  how_it_works: 'You order and pay, the restaurant accepts and cooks, and when the food is ready it is offered to the nearest free rider, who has 30 seconds to accept before it goes to the next one. Then you follow the rider live on the map.',
  human: "I can't connect you to a person in this chat, but I can look up anything in your order's records.",
  tomato_live: 'Tomato Live delivers food in Bengaluru: you order from a restaurant, the nearest free rider brings it, and you follow both live on the map.',
  delivery_fee: `Delivery costs ₹${(DELIVERY_FEE / 100).toFixed(2)} for each order from a menu. The cart shows the full price before you pay.`,
  discounts: 'There are no discounts, coupons or minimum order amounts on Tomato Live.',
  account: "I can't create or change accounts or passwords in this chat. The sign-in page is the place for that.",
  language: 'I understand English best, and simple questions in Hindi such as "mera order kahan hai".',
  off_topic: "I'm not sure about that one: I can only help with food orders on Tomato Live, such as where an order is, why it is late, payment, cancelling, or what to eat.",
  other: "I'm not sure I can help with that.",
  /** Read by the model, never by a customer: the one topic it answers in its own words (service.ts). */
  general: "Not about an order. Answer it yourself in at most three short sentences, or say that you don't know. Don't mention orders, riders, deliveries, prices, offers, links or phone numbers.",
} as const;
export type HelpTopic = keyof typeof HELP;
const HelpArg = z.strictObject({ topic: z.enum(Object.keys(HELP) as [HelpTopic, ...HelpTopic[]]) });

const FoodArg = z.strictObject({ search: z.string().max(1000).nullish() });
/** Words of a food question that name no dish. */
const NOT_FOOD = new Set('the and any all are can you your have has had with for from what which where who want need like something anything some give show tell see get eat eating food foods dish dishes menu menus restaurant restaurants suggest recommend order ordering good best nice nearby near today now please hungry cheap'.split(' '));

/**
 * Open demo and real restaurants, and the available dishes that fit the words asked for, best match first. One word
 * of a restaurant's name is not enough: "I live in a green house" is not about the Dosa House.
 */
async function findFood(search: string) {
  const words = [...new Set(search.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length > 2 && !NOT_FOOD.has(w)).map((w) => (w.length > 4 ? w.replace(/s$/, '') : w)))].slice(0, 20);
  const OPEN = `restaurants r join users u on u.id=r.id and (u.tag is null or u.tag='demo') and r.is_open`;
  const dishes = words.length ? (await pool.query(
    `select m.name dish, r.name restaurant, m.price price_paise from menu_items m join ${OPEN} on r.id=m.restaurant_id
      cross join lateral (select count(*) filter (where m.name ~* re) dish, count(*) filter (where r.cuisine ~* re) cuisine, count(*) filter (where r.name ~* re) place
                            from unnest($1::text[]) w cross join lateral (select '\\m' || w || '(s|es)?\\M' re) p) x
      where m.available and (x.dish > 0 or x.cuisine > 0 or x.place > 1) order by x.dish desc, x.cuisine + x.place desc, r.rating desc nulls last, m.sort_order, m.name limit 5`, [words])).rows : [];
  const restaurants = (await pool.query(`select r.name, r.cuisine, r.prep_minutes from ${OPEN} order by r.rating desc nulls last, r.name limit 8`)).rows;
  return { dishes, restaurants };
}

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
  ['find_food', 'Restaurants that are open and dishes that are available, with prices. For what to eat, a menu, or which restaurant has a dish. `search`: a dish, cuisine or restaurant name; leave it empty to list the restaurants.', { search: 'string' }],
  ['get_help_info', 'What support can and cannot do about a topic that no order record covers: a refund request, bad, cold, wrong or missing food, an order that never came, a complaint about a person, ingredients or allergies, changing the address or items, phone numbers, weather or traffic, who you are, what you can do, how ordering, paying or delivery works, the delivery fee, discounts, accounts and passwords, languages, what Tomato Live is, wanting a person, thanks, a greeting, goodbye. Use "general" for a question that has nothing to do with food orders, and "other" when you do not understand it.', { topic: 'string' }],
] as const;

export type ToolName = (typeof TOOL_DEFS)[number][0];

export const openAiTools = TOOL_DEFS.map(([name, description, params]) => ({
  type: 'function' as const,
  function: {
    name, description,
    parameters: 'search' in params
      ? { type: 'object', properties: { search: { type: 'string' } }, additionalProperties: false }
      : 'topic' in params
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
  if (name === 'find_food') {
    const food = FoodArg.safeParse(args);
    return food.success ? findFood(food.data.search ?? '') : { error: 'INVALID_ARGUMENTS', message: 'Only `search` (text) is accepted.' };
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
