import { config } from '../../config';
/** Delay classification from real timestamps and dispatch events only. */
export type DelayCategory =
  | 'PAYMENT_PENDING' | 'RESTAURANT_ACCEPTANCE_DELAY' | 'RESTAURANT_PREPARATION_DELAY' | 'NO_RIDERS_AVAILABLE'
  | 'OFFER_TIMEOUT' | 'RIDER_OFFLINE' | 'PICKUP_DELAY' | 'DELIVERY_DELAY' | 'INSUFFICIENT_DATA' | 'ON_TIME';

export type DelayInput = {
  status: string;
  payment_status: string;
  created_at: string | Date;
  paid_at?: string | Date | null;
  accepted_at?: string | Date | null;
  ready_at?: string | Date | null;
  assigned_at?: string | Date | null;
  picked_up_at?: string | Date | null;
  delivered_at?: string | Date | null;
  prep_minutes: number;
  trip_m: number | null;               // pickup -> dropoff straight-line
  rider_last_seen?: string | Date | null;
  offers_expired: number;
  offers_rejected: number;
  no_rider_events: number;
  now?: number;
};

export type DelayResult = {
  category: DelayCategory;
  late: boolean;
  confidence: number;
  evidence: string[];
  timestamps: Record<string, string | null>;
  suggested_action: string;
};

// Thresholds (minutes). Generous on purpose: classify only clear delays.
const T = { payment: 5, accept: 5, prepGrace: 5, assign: 4, pickupGrace: 8, deliveryGrace: 10, offline: 1 };
const mins = (a?: string | Date | null, b?: number | string | Date | null) =>
  a ? ((b ? new Date(b).getTime() : Date.now()) - new Date(a).getTime()) / 60_000 : null;
/** Expected ride from the restaurant to the customer at 22 km/h; trip_m is the straight-line distance. */
const rideMinutes = (trip_m?: number | null) => (trip_m ? (trip_m * config.ROAD_FACTOR) / 1000 / 22 * 60 : 15);
const iso = (d?: string | Date | null) => (d ? new Date(d).toISOString() : null);

export function classifyDelay(i: DelayInput): DelayResult {
  const now = i.now ?? Date.now();
  const timestamps = {
    created_at: iso(i.created_at), paid_at: iso(i.paid_at), accepted_at: iso(i.accepted_at), ready_at: iso(i.ready_at),
    assigned_at: iso(i.assigned_at), picked_up_at: iso(i.picked_up_at), delivered_at: iso(i.delivered_at),
  };
  const r = (category: DelayCategory, late: boolean, confidence: number, evidence: string[], suggested_action: string): DelayResult =>
    ({ category, late, confidence, evidence, timestamps, suggested_action });
  const fmt = (m: number) => (m < 1 ? 'less than a minute' : m < 60 ? `${m.toFixed(1)} min` : `${Math.floor(m / 60)} h ${Math.floor(m % 60)} min`);

  if (i.status === 'CANCELLED') return r('INSUFFICIENT_DATA', false, 1, ['Order was cancelled.'], 'None.');
  if (i.status === 'DELIVERED') {
    const total = mins(i.created_at, i.delivered_at ?? undefined)!;
    const expected = i.prep_minutes + T.accept + T.assign + rideMinutes(i.trip_m) + T.deliveryGrace;
    return total <= expected
      ? r('ON_TIME', false, 0.9, [`Delivered in ${fmt(total)} (budget ${fmt(expected)}).`], 'None.')
      : r('DELIVERY_DELAY', true, 0.6, [`Delivered in ${fmt(total)}, over the ${fmt(expected)} budget.`], 'Review the slowest stage in the timeline.');
  }

  if (i.payment_status !== 'PAID') {
    const w = mins(i.created_at, now)!;
    return w > T.payment
      ? r('PAYMENT_PENDING', true, 0.95, [`No successful payment ${fmt(w)} after the order was placed.`], 'Prompt the customer to complete payment or auto-cancel.')
      : r('ON_TIME', false, 0.7, [`Awaiting payment for ${fmt(w)} (threshold ${T.payment} min).`], 'None.');
  }
  if (i.status === 'PLACED') {
    const w = mins(i.paid_at ?? i.created_at, now)!;
    return w > T.accept
      ? r('RESTAURANT_ACCEPTANCE_DELAY', true, 0.9, [`Paid ${fmt(w)} ago; restaurant has not accepted (threshold ${T.accept} min).`], 'Call the restaurant; reassign if it is not responding.')
      : r('ON_TIME', false, 0.8, [`Paid ${fmt(w)} ago; waiting for restaurant acceptance.`], 'None.');
  }
  if (i.status === 'ACCEPTED') {
    const w = mins(i.accepted_at, now)!;
    const limit = i.prep_minutes + T.prepGrace;
    return w > limit
      ? r('RESTAURANT_PREPARATION_DELAY', true, 0.85, [`Accepted ${fmt(w)} ago; expected prep ${i.prep_minutes} min (+${T.prepGrace} grace).`], 'Check with the kitchen; notify the customer.')
      : r('ON_TIME', false, 0.8, [`Preparing for ${fmt(w)} of ~${i.prep_minutes} min.`], 'None.');
  }
  if (i.status === 'READY' && !i.assigned_at) {
    const w = mins(i.ready_at, now)!;
    if (w <= T.assign) return r('ON_TIME', false, 0.7, [`Ready ${fmt(w)} ago; dispatch in progress.`], 'None.');
    if (i.offers_expired >= 2 && i.offers_expired >= i.no_rider_events) {
      return r('OFFER_TIMEOUT', true, 0.85, [`Ready ${fmt(w)} ago; ${i.offers_expired} offers expired without a response${i.offers_rejected ? `, ${i.offers_rejected} rejected` : ''}.`], 'Contact nearby riders; consider incentives for this pickup.');
    }
    if (i.no_rider_events > 0) {
      return r('NO_RIDERS_AVAILABLE', true, 0.85, [`Ready ${fmt(w)} ago; ${i.no_rider_events} dispatch attempts found no free rider in range.`], 'Widen the radius or reposition idle riders toward this zone.');
    }
    return r('INSUFFICIENT_DATA', true, 0.4, [`Ready ${fmt(w)} ago without assignment; no dispatch outcome recorded yet.`], 'Check the dispatch worker and queue health.');
  }
  // Assigned: rider liveness first.
  const silent = mins(i.rider_last_seen ?? null, now);
  if (silent !== null && silent > T.offline) {
    return r('RIDER_OFFLINE', true, 0.9, [`Assigned rider's last location was ${fmt(silent)} ago (offline after 1 min).`], 'Call the rider; reassign if unreachable.');
  }
  if (i.status === 'READY') {
    const w = mins(i.assigned_at, now)!;
    return w > T.pickupGrace + 5
      ? r('PICKUP_DELAY', true, 0.75, [`Rider assigned ${fmt(w)} ago and has not picked up.`], 'Check rider progress toward the restaurant.')
      : r('ON_TIME', false, 0.8, [`Rider assigned ${fmt(w)} ago, heading to the restaurant.`], 'None.');
  }
  if (i.status === 'PICKED_UP') {
    const w = mins(i.picked_up_at, now)!;
    const expected = rideMinutes(i.trip_m) + T.deliveryGrace;
    return w > expected
      ? r('DELIVERY_DELAY', true, 0.7, [`Picked up ${fmt(w)} ago; expected ~${fmt(expected)} including grace.`], 'Check rider route; inform the customer.')
      : r('ON_TIME', false, 0.85, [`On the way for ${fmt(w)} of ~${fmt(expected)}.`], 'None.');
  }
  return r('INSUFFICIENT_DATA', false, 0.3, ['Not enough data to classify.'], 'None.');
}
