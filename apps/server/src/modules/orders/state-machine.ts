import type { Actor } from '../auth/auth';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export const TERMINAL: ReadonlySet<OrderStatus> = new Set(['DELIVERED', 'CANCELLED']);

/** The only forward edges. Everything else (skips, backwards) is illegal. */
export const NEXT: Partial<Record<OrderStatus, OrderStatus>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'READY',
  READY: 'PICKED_UP',
  PICKED_UP: 'DELIVERED',
};

/** Who may cancel, and from which states. */
export const CANCELLABLE_FROM: Record<Actor['role'], ReadonlySet<OrderStatus>> = {
  CUSTOMER: new Set(['PLACED', 'ACCEPTED']),          // before the kitchen finishes
  RESTAURANT: new Set(['PLACED', 'ACCEPTED', 'READY']), // until a rider picks it up
  ADMIN: new Set(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP']),
  RIDER: new Set(),                                    // riders reject offers instead
};

export type OrderFacts = {
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
};

export type TransitionVerdict =
  | { ok: true; noop?: boolean }
  | { ok: false; http: number; code: string; message: string };

const deny = (http: number, code: string, message: string): TransitionVerdict => ({ ok: false, http, code, message });

/** Centralised transition check: legality, role, ownership and preconditions. */
export function checkTransition(o: OrderFacts, to: OrderStatus, actor: Actor): TransitionVerdict {
  const owns =
    actor.role === 'ADMIN' ||
    (actor.role === 'CUSTOMER' && o.customer_id === actor.id) ||
    (actor.role === 'RESTAURANT' && o.restaurant_id === actor.id) ||
    (actor.role === 'RIDER' && o.rider_id === actor.id);

  if (to === 'CANCELLED') {
    if (!owns) return deny(403, 'FORBIDDEN', 'You cannot cancel this order.');
    if (o.status === 'CANCELLED') return { ok: true, noop: true };
    if (TERMINAL.has(o.status)) return deny(409, 'ORDER_TERMINAL', `Order is already ${o.status}.`);
    if (!CANCELLABLE_FROM[actor.role].has(o.status)) {
      return deny(409, 'CANCELLATION_NOT_ALLOWED', `A ${actor.role.toLowerCase()} cannot cancel an order in status ${o.status}.`);
    }
    return { ok: true };
  }

  // Role gates per target state.
  const restaurantStep = to === 'ACCEPTED' || to === 'READY';
  const riderStep = to === 'PICKED_UP' || to === 'DELIVERED';
  if (restaurantStep && !(actor.role === 'ADMIN' || (actor.role === 'RESTAURANT' && o.restaurant_id === actor.id))) {
    return deny(403, 'FORBIDDEN', `Only the order's restaurant can mark it ${to}.`);
  }
  if (riderStep) {
    if (actor.role !== 'RIDER') return deny(403, 'FORBIDDEN', `Only the assigned rider can mark an order ${to}.`);
    if (!o.rider_id) return deny(409, 'RIDER_NOT_ASSIGNED', 'No rider is assigned to this order yet.');
    if (o.rider_id !== actor.id) return deny(403, 'NOT_ASSIGNED_RIDER', 'This order is assigned to a different rider.');
  }
  if (to === 'PLACED') return deny(409, 'INVALID_ORDER_TRANSITION', 'An order cannot move back to PLACED.');

  if (o.status === to) return { ok: true, noop: true }; // idempotent retry of the same step
  if (TERMINAL.has(o.status)) return deny(409, 'ORDER_TERMINAL', `Order is already ${o.status}; no further transitions.`);
  if (NEXT[o.status] !== to) {
    return deny(409, 'INVALID_ORDER_TRANSITION', `Cannot move order from ${o.status} to ${to}. Next allowed status is ${NEXT[o.status]}.`);
  }
  if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
    return deny(409, 'PAYMENT_REQUIRED', 'The order cannot be accepted until payment has succeeded.');
  }
  return { ok: true };
}

export const timestampColumn: Record<OrderStatus, string | null> = {
  PLACED: null,
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};
