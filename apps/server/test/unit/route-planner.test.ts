import { describe, expect, it } from 'vitest';
import { checkBatch, planRoute, type Job, type Plan } from '../../src/modules/dispatch/route-planner';
import { roadDistance, travelMinutes, type LatLng } from '../../src/lib/geo';

/** Seeded, so every run checks the same routes. */
function rng(seed: number) { let s = seed; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); }
const center = { lat: 12.9716, lng: 77.5946 };
const point = (r: () => number, m: number): LatLng => ({ lat: center.lat + ((r() - 0.5) * m) / 111_320, lng: center.lng + ((r() - 0.5) * m) / 108_000 });
const problem = (seed: number, n: number, pickedShare = 0.3) => {
  const r = rng(seed * 7919 + n);
  const jobs: Job[] = Array.from({ length: n }, (_, i) => ({ order_id: `o${i}`, pickup: point(r, 4000), dropoff: point(r, 8000), picked: r() < pickedShare }));
  return { start: point(r, 4000), jobs };
};

/** What the planner minimises: metres driven plus the sum of all delivery times in minutes. */
const score = (p: Plan) => p.total_m + Object.values(p.arrival_min).reduce((a, b) => a + b, 0);

/** Every feasible order of stops, one by one: slow and obviously right. */
function bruteForce(start: LatLng, jobs: Job[]) {
  let best = Infinity;
  const state: number[] = jobs.map((j) => (j.picked ? 1 : 0));
  const go = (pos: LatLng, m: number, min: number, sum: number) => {
    if (state.every((s) => s === 2)) { best = Math.min(best, m + sum); return; }
    jobs.forEach((j, i) => {
      if (state[i] === 2) return;
      const pickup = state[i] === 0, to = pickup ? j.pickup : j.dropoff, d = roadDistance(pos, to), at = min + travelMinutes(d);
      state[i]!++;
      go(to, m + d, at + (pickup ? 3 : 2), sum + (pickup ? 0 : at));
      state[i]!--;
    });
  };
  go(start, 0, 0, 0);
  return best;
}

function expectValid(p: Plan, jobs: Job[]) {
  expect(p.stops).toHaveLength(jobs.reduce((n, j) => n + (j.picked ? 1 : 2), 0));
  for (const j of jobs) {
    const pick = p.stops.findIndex((s) => s.order_id === j.order_id && s.kind === 'PICKUP');
    const drop = p.stops.findIndex((s) => s.order_id === j.order_id && s.kind === 'DROPOFF');
    expect(drop).toBeGreaterThanOrEqual(0);
    if (j.picked) expect(pick).toBe(-1); else { expect(pick).toBeGreaterThanOrEqual(0); expect(pick).toBeLessThan(drop); }
    expect(p.arrival_min[j.order_id]).toBeGreaterThan(0);
  }
  p.stops.forEach((s, i) => { if (i) expect(s.at_m).toBeGreaterThanOrEqual(p.stops[i - 1]!.at_m); });
}

describe('route planner', () => {
  it.each([1, 2, 3, 4])('finds the best route for %i orders (compared with trying every route)', (n) => {
    for (let seed = 1; seed <= (n < 4 ? 40 : 12); seed++) {
      const { start, jobs } = problem(seed, n);
      const p = planRoute(start, jobs);
      expectValid(p, jobs);
      expect(Math.abs(score(p) - bruteForce(start, jobs)), `seed ${seed}`).toBeLessThan(1);
    }
  });

  it.each([5, 6, 10])('plans %i orders without blocking the process', (n) => {
    planRoute(problem(99, n, 0).start, problem(99, n, 0).jobs); // compile first
    for (let seed = 1; seed <= 5; seed++) {
      const { start, jobs } = problem(seed, n, 0); // nothing picked yet: the most stops
      const t = performance.now();
      const p = planRoute(start, jobs);
      expect(performance.now() - t).toBeLessThan(50);
      expectValid(p, jobs);
    }
  });

  it('gives the same plan for the same input', () => {
    for (const n of [2, 5, 6, 10]) {
      const { start, jobs } = problem(3, n);
      expect(planRoute(start, jobs)).toEqual(planRoute(start, jobs));
    }
  });

  it('stays close to the best route when there are too many orders to try everything', async () => {
    const { bestOrder, goodOrder } = await import('../../src/modules/dispatch/route-planner');
    const ratios: number[] = [];
    for (const n of [4, 5, 6]) for (let seed = 1; seed <= 15; seed++) {
      const { start, jobs } = problem(seed, n);
      ratios.push(goodOrder(start, jobs).cost / bestOrder(start, jobs).cost);
    }
    expect(Math.min(...ratios)).toBeGreaterThanOrEqual(0.999999);
    expect(ratios.reduce((a, b) => a + b, 0) / ratios.length).toBeLessThan(1.03);
    expect(Math.max(...ratios)).toBeLessThan(1.2);
  });

  it('handles an empty route', () => expect(planRoute(center, [])).toEqual({ stops: [], total_m: 0, arrival_min: {} }));
});

describe('batch check with a full rider', () => {
  const limits = { maxDetourM: 2500, maxPickupGapM: 1500, maxDelayMin: 12 };
  const near = (id: string, dx: number, dropM: number, picked = false): Job => ({
    order_id: id, picked, pickup: { lat: center.lat + 200 / 111_320, lng: center.lng + dx / 108_000 }, dropoff: { lat: center.lat + dropM / 111_320, lng: center.lng + dx / 108_000 },
  });
  it.each([1, 2, 3, 4, 5, 9])('judges a compatible and an incompatible order for a rider holding %i', (held) => {
    const existing = Array.from({ length: held }, (_, i) => near(`h${i}`, i * 20, 2500 + i * 20, i === 0));
    const t = performance.now();
    expect(checkBatch(center, existing, near('new', 30, 2520), { ...limits, maxDelayMin: 40 })).toMatchObject({ compatible: true });
    expect(checkBatch(center, existing, near('new', 30, -6000), limits)).toMatchObject({ compatible: false });
    expect(checkBatch(center, existing, { ...near('new', 6000, 2500) }, limits)).toMatchObject({ compatible: false, reason: 'pickup too far from current route' });
    expect(performance.now() - t).toBeLessThan(150);
  });
});
