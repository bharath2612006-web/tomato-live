import { config } from '../../config';
import { haversine, roadDistance, travelMinutes, type LatLng } from '../../lib/geo';
import { planRoute, type Job } from '../dispatch/route-planner';
import type { Basis, Legs } from '../../lib/routing';

export type EtaInput = {
  order_id: string;
  status: string;
  prep_minutes: number;
  accepted_at: string | Date | null;
  pickup: LatLng;
  dropoff: LatLng;
  rider?: { lat: number; lng: number; last_seen: string | Date } | null;
  /** Other orders on the same rider (batched route), excluding this one. */
  co_jobs?: Job[];
  /** Leg distances from the routing engine; estimated when absent. */
  legs?: Legs;
  now?: number;
};

export type Eta = {
  order_id: string;
  stage: 'AWAITING_RESTAURANT' | 'PREPARING' | 'FINDING_RIDER' | 'TO_RESTAURANT' | 'TO_CUSTOMER' | 'DONE';
  eta_minutes: number | null;
  eta_at: string | null;
  remaining_m: number | null;
  confidence: 'high' | 'medium' | 'low' | 'none';
  /** road_route: distances along real roads. estimated_road_distance: straight line x ROAD_FACTOR. */
  basis: Basis;
  location_age_s: number | null;
  stale_location: boolean;
  batched: boolean;
  note: string;
};

const FIND_RIDER_ALLOWANCE_MIN = 3;
/** Seconds after which a position is no longer precise. */
export const staleAfter = () => Math.min(20, config.RIDER_OFFLINE_AFTER_SECONDS / 3);

/** ETA from real data only. When inputs are insufficient it returns null rather than guessing. */
export function computeEta(i: EtaInput): Eta {
  const now = i.now ?? Date.now();
  const leg = i.legs?.leg ?? roadDistance;
  const basis: Basis = i.legs?.basis ?? 'estimated_road_distance';
  const by = basis === 'road_route' ? 'by road' : 'estimated';
  const base = { order_id: i.order_id, basis, batched: false, location_age_s: null, stale_location: false };
  const make = (stage: Eta['stage'], minutes: number | null, remaining: number | null, confidence: Eta['confidence'], note: string, extra: Partial<Eta> = {}): Eta => ({
    ...base, stage, eta_minutes: minutes == null ? null : Math.max(1, Math.round(minutes)),
    eta_at: minutes == null ? null : new Date(now + minutes * 60_000).toISOString(),
    remaining_m: remaining == null ? null : Math.round(remaining), confidence, note, ...extra,
  });
  const trip = leg(i.pickup, i.dropoff);

  switch (i.status) {
    case 'DELIVERED':
    case 'CANCELLED':
      return make('DONE', null, null, 'none', `Order is ${i.status.toLowerCase()}.`);
    case 'PLACED':
      return make('AWAITING_RESTAURANT', null, null, 'none', 'Waiting for payment and restaurant acceptance; no ETA until the kitchen accepts.');
    case 'ACCEPTED': {
      const elapsed = i.accepted_at ? (now - new Date(i.accepted_at).getTime()) / 60_000 : 0;
      const prepLeft = Math.max(1, i.prep_minutes - elapsed);
      return make('PREPARING', prepLeft + FIND_RIDER_ALLOWANCE_MIN + config.PICKUP_OVERHEAD_MIN + travelMinutes(trip), trip, 'low',
        `Kitchen prep (~${Math.round(prepLeft)} min left) + rider assignment + ${(trip / 1000).toFixed(1)} km delivery (${by}).`);
    }
  }

  if (!i.rider) {
    // READY but unassigned: we know the trip, not who will drive it.
    return make('FINDING_RIDER', FIND_RIDER_ALLOWANCE_MIN + config.PICKUP_OVERHEAD_MIN + travelMinutes(trip), trip, 'low', 'Food is ready; finding the nearest available rider.');
  }

  const age = Math.max(0, (now - new Date(i.rider.last_seen).getTime()) / 1000);
  const stale = age > staleAfter();
  const offline = age > config.RIDER_OFFLINE_AFTER_SECONDS;
  const pickedUp = i.status === 'PICKED_UP';
  const others = i.co_jobs?.length ?? 0;
  const batched = others > 0;
  if (offline) {
    // No ping for longer than the offline threshold: any number would be invented.
    return make(pickedUp ? 'TO_CUSTOMER' : 'TO_RESTAURANT', null, null, 'none',
      `Rider's location has not updated for ${humanAge(age)} (offline after ${config.RIDER_OFFLINE_AFTER_SECONDS} s), so no reliable ETA can be given.`,
      { location_age_s: Math.round(age), stale_location: true, batched });
  }
  const me: Job = { order_id: i.order_id, pickup: i.pickup, dropoff: i.dropoff, picked: pickedUp };
  const jobs = [me, ...(i.co_jobs ?? [])];
  const plan = planRoute({ lat: i.rider.lat, lng: i.rider.lng }, jobs, config.PICKUP_OVERHEAD_MIN, 2, leg);
  let minutes = plan.arrival_min[i.order_id] ?? 0;
  const myDrop = plan.stops.find((s) => s.order_id === i.order_id && s.kind === 'DROPOFF');
  const remaining = myDrop?.at_m ?? haversine(i.rider, i.dropoff);
  // A stale fix means the rider has probably moved on; pad rather than pretend precision.
  if (stale) minutes += Math.min(age / 60, 5) * 0.5;
  const confidence: Eta['confidence'] = stale ? 'medium' : 'high';
  const note = `${pickedUp ? 'Rider has your order' : 'Rider assigned, pickup pending'}${batched ? ` (trip shared with ${others} other order${others > 1 ? 's' : ''}, so the rider may make another stop)` : ''}; ${(remaining / 1000).toFixed(1)} km remaining (${by}) at ~${config.AVG_SPEED_KMPH} km/h${stale ? `; last location ${Math.round(age)} s old` : ''}.`;
  return make(pickedUp ? 'TO_CUSTOMER' : 'TO_RESTAURANT', minutes, remaining, confidence, note, {
    location_age_s: Math.round(age), stale_location: stale, batched,
  });
}

export function humanAge(s: number) {
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

/**
 * Damp jitter between successive pings: ignore sub-30s wobble, and move only
 * halfway toward a new estimate unless the stage changed. What is shown stays
 * within a fifth of the time left (at least 30 s) of the new estimate, so it
 * keeps up with a fast rider and is not minutes behind at the door.
 */
export function smoothEta(prevIso: string | null, prevStage: string | null, next: Eta, now = Date.now()): Eta {
  if (!prevIso || !next.eta_at || prevStage !== next.stage) return next;
  const prev = new Date(prevIso).getTime();
  const cur = new Date(next.eta_at).getTime();
  if (prev < now) return next;
  const delta = cur - prev;
  if (Math.abs(delta) < 30_000) return { ...next, eta_at: prevIso, eta_minutes: Math.max(1, Math.round((prev - now) / 60_000)) };
  const slack = Math.max(30_000, (cur - now) * 0.2);
  const smoothed = Math.min(cur + slack, Math.max(cur - slack, prev + delta * 0.5));
  return { ...next, eta_at: new Date(smoothed).toISOString(), eta_minutes: Math.max(1, Math.round((smoothed - now) / 60_000)) };
}
