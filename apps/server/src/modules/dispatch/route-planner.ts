import { roadDistance, travelMinutes, type LatLng } from '../../lib/geo';
import type { LegCost } from '../../lib/routing';

/** A delivery job on a rider's route. picked=true means only the dropoff remains. */
export type Job = { order_id: string; pickup: LatLng; dropoff: LatLng; picked: boolean };
export type Stop = { order_id: string; kind: 'PICKUP' | 'DROPOFF'; lat: number; lng: number; at_m: number; at_min: number };
export type Plan = { stops: Stop[]; total_m: number; arrival_min: Record<string, number> };

/**
 * Best stop sequence for a rider (exhaustive search over precedence-feasible
 * orders: each PICKUP before its DROPOFF). Riders carry <= capacity orders
 * (2 by default -> at most 4 stops -> 6 feasible sequences), so this is exact.
 * Pure: leg costs are looked up beforehand (routing.ts) or estimated.
 */
export function planRoute(start: LatLng, jobs: Job[], pickupOverheadMin = 3, dropoffOverheadMin = 2, leg: LegCost = roadDistance): Plan {
  const stops: Array<{ order_id: string; kind: 'PICKUP' | 'DROPOFF'; p: LatLng }> = [];
  for (const j of jobs) {
    if (!j.picked) stops.push({ order_id: j.order_id, kind: 'PICKUP', p: j.pickup });
    stops.push({ order_id: j.order_id, kind: 'DROPOFF', p: j.dropoff });
  }
  let best: Plan | undefined;
  const used = new Array(stops.length).fill(false);
  const seq: number[] = [];
  const picked = new Set(jobs.filter((j) => j.picked).map((j) => j.order_id));

  const evaluate = () => {
    let pos = start, m = 0, min = 0;
    const out: Stop[] = [];
    const arrival: Record<string, number> = {};
    for (const i of seq) {
      const s = stops[i]!;
      const d = leg(pos, s.p);
      m += d;
      min += travelMinutes(d);
      out.push({ order_id: s.order_id, kind: s.kind, lat: s.p.lat, lng: s.p.lng, at_m: Math.round(m), at_min: Math.round(min * 10) / 10 });
      if (s.kind === 'DROPOFF') arrival[s.order_id] = min;
      min += s.kind === 'PICKUP' ? pickupOverheadMin : dropoffOverheadMin;
      pos = s.p;
    }
    // Objective: total distance, tie-broken by the sum of delivery times.
    const score = m + Object.values(arrival).reduce((a, b) => a + b, 0);
    const bestScore = best ? best.total_m + Object.values(best.arrival_min).reduce((a, b) => a + b, 0) : Infinity;
    if (score < bestScore) best = { stops: out, total_m: Math.round(m), arrival_min: arrival };
  };

  const rec = () => {
    if (seq.length === stops.length) return evaluate();
    for (let i = 0; i < stops.length; i++) {
      if (used[i]) continue;
      const s = stops[i]!;
      if (s.kind === 'DROPOFF' && !picked.has(s.order_id)) continue;
      used[i] = true; seq.push(i);
      const added = s.kind === 'PICKUP';
      if (added) picked.add(s.order_id);
      rec();
      if (added) picked.delete(s.order_id);
      seq.pop(); used[i] = false;
    }
  };
  rec();
  return best ?? { stops: [], total_m: 0, arrival_min: {} };
}

export type BatchCheck = {
  compatible: boolean;
  reason: string;
  extra_m: number;
  detour_m: number;
  pickup_gap_m: number;
  max_delay_min: number;
  plan?: Plan;
};

/** Can `job` be added to a rider already carrying `existing` within the batching limits? */
export function checkBatch(rider: LatLng, existing: Job[], job: Job, limits: { maxDetourM: number; maxPickupGapM: number; maxDelayMin: number }): BatchCheck {
  const before = planRoute(rider, existing);
  const after = planRoute(rider, [...existing, job]);
  const own = roadDistance(job.pickup, job.dropoff);
  const extra = after.total_m - before.total_m;
  const detour = Math.max(0, extra - own);
  const anchors = [rider, ...existing.filter((e) => !e.picked).map((e) => e.pickup)];
  const gap = Math.min(...anchors.map((a) => roadDistance(a, job.pickup)));
  let maxDelay = 0;
  for (const e of existing) maxDelay = Math.max(maxDelay, (after.arrival_min[e.order_id] ?? 0) - (before.arrival_min[e.order_id] ?? 0));
  const base = { extra_m: Math.round(extra), detour_m: Math.round(detour), pickup_gap_m: Math.round(gap), max_delay_min: Math.round(maxDelay * 10) / 10, plan: after };
  if (gap > limits.maxPickupGapM) return { compatible: false, reason: 'pickup too far from current route', ...base };
  if (detour > limits.maxDetourM) return { compatible: false, reason: 'detour exceeds limit', ...base };
  if (maxDelay > limits.maxDelayMin) return { compatible: false, reason: 'delays an existing delivery too much', ...base };
  return { compatible: true, reason: 'within detour, pickup-gap and delay limits', ...base };
}
