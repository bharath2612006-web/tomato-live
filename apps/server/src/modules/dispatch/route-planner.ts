import { roadDistance, travelMinutes, type LatLng } from '../../lib/geo';
import type { LegCost } from '../../lib/routing';

/** A delivery job on a rider's route. picked=true means only the dropoff remains. */
export type Job = { order_id: string; pickup: LatLng; dropoff: LatLng; picked: boolean };
export type Stop = { order_id: string; kind: 'PICKUP' | 'DROPOFF'; lat: number; lng: number; at_m: number; at_min: number };
export type Plan = { stops: Stop[]; total_m: number; arrival_min: Record<string, number> };

/**
 * Up to this many orders the best route is found exactly; above it, a good one is built step by step.
 * Both take about a millisecond, whatever the capacity (1 to 10): this runs inside dispatch and on every ping.
 */
const EXACT_MAX_ORDERS = 5;

type Node = { job: number; kind: 'PICKUP' | 'DROPOFF'; p: LatLng };
type Problem = { jobs: Job[]; nodes: Node[]; pickup: number[]; dropoff: number[]; d: Float64Array; w: number; overhead: { PICKUP: number; DROPOFF: number } };
/** Stops as indexes into `nodes`, and their cost: metres plus the sum of all delivery times in minutes. */
type Order = { seq: number[]; cost: number };

/** All leg costs are looked up once; index 0 of the matrix is the rider, node i is at i + 1. */
function problem(start: LatLng, jobs: Job[], leg: LegCost, pickupMin: number, dropoffMin: number): Problem {
  const nodes: Node[] = [];
  const pickup: number[] = [], dropoff: number[] = [];
  jobs.forEach((j, job) => {
    pickup.push(j.picked ? -1 : nodes.push({ job, kind: 'PICKUP', p: j.pickup }) - 1);
    dropoff.push(nodes.push({ job, kind: 'DROPOFF', p: j.dropoff }) - 1);
  });
  const w = nodes.length + 1;
  const d = new Float64Array(w * w);
  const at = [start, ...nodes.map((n) => n.p)];
  for (let i = 0; i < w; i++) for (let k = 1; k < w; k++) if (i !== k) d[i * w + k] = leg(at[i]!, at[k]!);
  return { jobs, nodes, pickup, dropoff, d, w, overhead: { PICKUP: pickupMin, DROPOFF: dropoffMin } };
}

/**
 * Exact, by dynamic programming over (progress of every order, last stop). Every minute spent delays all
 * orders not yet delivered, so a leg costs its metres plus its minutes times that number of orders.
 * 3^n x 2n states: 5 orders are 2,430 states, where trying every sequence would be 113,400.
 */
function exact(x: Problem): Order {
  const n = x.jobs.length, L = x.w;
  const pow = Array.from({ length: n + 1 }, (_, i) => 3 ** i);
  const states = pow[n]!;
  const cost = new Float64Array(states * L).fill(Infinity);
  const from = new Int32Array(states * L).fill(-1);
  // One base-3 digit per order: 0 = to pick up, 1 = on board, 2 = delivered.
  const first = x.jobs.reduce((c, j, i) => c + (j.picked ? pow[i]! : 0), 0);
  cost[first * L] = 0;
  for (let code = first; code < states - 1; code++) { // every move raises the code, so ascending order works
    let open = 0;
    for (let i = 0; i < n; i++) if (Math.floor(code / pow[i]!) % 3 < 2) open++;
    for (let last = 0; last < L; last++) {
      const c = cost[code * L + last]!;
      if (c === Infinity) continue;
      for (let i = 0; i < n; i++) {
        const digit = Math.floor(code / pow[i]!) % 3;
        if (digit === 2) continue;
        const node = digit === 0 ? x.pickup[i]! : x.dropoff[i]!;
        const m = x.d[last * L + node + 1]!;
        const next = (code + pow[i]!) * L + node + 1;
        const total = c + m + travelMinutes(m) * open + (digit === 0 ? x.overhead.PICKUP * open : x.overhead.DROPOFF * (open - 1));
        if (total < cost[next]!) { cost[next] = total; from[next] = code * L + last; }
      }
    }
  }
  let end = (states - 1) * L;
  for (let last = 1; last < L; last++) if (cost[(states - 1) * L + last]! < cost[end]!) end = (states - 1) * L + last;
  const seq: number[] = [];
  for (let at = end; at >= 0 && at % L !== 0; at = from[at]!) seq.push((at % L) - 1);
  return { seq: seq.reverse(), cost: cost[end]! };
}

function costOf(x: Problem, seq: number[]) {
  let last = 0, m = 0, min = 0, arrivals = 0;
  for (const i of seq) {
    const leg = x.d[last * x.w + i + 1]!;
    m += leg;
    min += travelMinutes(leg);
    const kind = x.nodes[i]!.kind;
    if (kind === 'DROPOFF') arrivals += min;
    min += x.overhead[kind];
    last = i + 1;
  }
  return m + arrivals;
}

/** Cheapest place for one order in a route, trying every position for its pickup and every later one for its dropoff. */
function insertJob(x: Problem, seq: number[], job: number): Order {
  let best: Order = { seq, cost: Infinity };
  const pick = x.pickup[job]!, drop = x.dropoff[job]!;
  for (let i = 0; i <= (pick < 0 ? 0 : seq.length); i++) {
    const withPick = pick < 0 ? seq : [...seq.slice(0, i), pick, ...seq.slice(i)];
    for (let k = pick < 0 ? 0 : i + 1; k <= withPick.length; k++) {
      const s = [...withPick.slice(0, k), drop, ...withPick.slice(k)];
      const cost = costOf(x, s);
      if (cost < best.cost) best = { seq: s, cost };
    }
  }
  return best;
}

/** Good, not proven best: add orders one at a time at their cheapest place, then move single orders while that helps. */
function insertion(x: Problem): Order {
  let best: Order = { seq: [], cost: 0 };
  for (let j = 0; j < x.jobs.length; j++) best = insertJob(x, best.seq, j);
  for (let pass = 0; pass < 4; pass++) {
    const before = best.cost;
    for (let j = 0; j < x.jobs.length; j++) {
      const moved = insertJob(x, best.seq.filter((i) => x.nodes[i]!.job !== j), j);
      if (moved.cost < best.cost - 1e-6) best = moved;
    }
    if (best.cost >= before - 1e-6) break;
  }
  return best;
}

export const bestOrder = (start: LatLng, jobs: Job[], leg: LegCost = roadDistance) => exact(problem(start, jobs, leg, 3, 2));
export const goodOrder = (start: LatLng, jobs: Job[], leg: LegCost = roadDistance) => insertion(problem(start, jobs, leg, 3, 2));

/**
 * Stop sequence for a rider, each PICKUP before its DROPOFF: least total distance plus delivery times.
 * Pure and deterministic; leg costs are looked up beforehand (routing.ts) or estimated.
 */
export function planRoute(start: LatLng, jobs: Job[], pickupOverheadMin = 3, dropoffOverheadMin = 2, leg: LegCost = roadDistance): Plan {
  if (!jobs.length) return { stops: [], total_m: 0, arrival_min: {} };
  const x = problem(start, jobs, leg, pickupOverheadMin, dropoffOverheadMin);
  const { seq } = jobs.length <= EXACT_MAX_ORDERS ? exact(x) : insertion(x);
  let last = 0, m = 0, min = 0;
  const arrival: Record<string, number> = {};
  const stops = seq.map((i): Stop => {
    const n = x.nodes[i]!, order_id = jobs[n.job]!.order_id, d = x.d[last * x.w + i + 1]!;
    m += d;
    min += travelMinutes(d);
    const stop = { order_id, kind: n.kind, lat: n.p.lat, lng: n.p.lng, at_m: Math.round(m), at_min: Math.round(min * 10) / 10 };
    if (n.kind === 'DROPOFF') arrival[order_id] = min;
    min += x.overhead[n.kind];
    last = i + 1;
    return stop;
  });
  return { stops, total_m: Math.round(m), arrival_min: arrival };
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
