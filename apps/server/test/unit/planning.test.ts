import { describe, expect, it } from 'vitest';
import { checkBatch, planRoute } from '../../src/modules/dispatch/route-planner';
import { computeEta, smoothEta } from '../../src/modules/tracking/eta';
import { haversine, jitter } from '../../src/lib/geo';
import { surgeDecision } from '../../src/modules/dispatch/surge';
import { requestHash } from '../../src/modules/orders/service';

const A = { lat: 12.9716, lng: 77.5946 };
const off = (p: { lat: number; lng: number }, dLatM: number, dLngM: number) => ({ lat: p.lat + dLatM / 111320, lng: p.lng + dLngM / (111320 * Math.cos((p.lat * Math.PI) / 180)) });

describe('geo', () => {
  it('computes distances in meters', () => {
    expect(haversine(A, off(A, 1000, 0))).toBeGreaterThan(995);
    expect(haversine(A, off(A, 1000, 0))).toBeLessThan(1005);
    for (let i = 0; i < 100; i++) expect(haversine(A, jitter(A, 500))).toBeLessThanOrEqual(501);
  });
});

describe('route planner and batching', () => {
  const rider = A;
  const job = (id: string, p: any, d: any, picked = false) => ({ order_id: id, pickup: p, dropoff: d, picked });

  it('always visits a pickup before its dropoff', () => {
    const plan = planRoute(rider, [job('a', off(A, 500, 0), off(A, 2000, 0)), job('b', off(A, 600, 100), off(A, 2200, 200))]);
    for (const id of ['a', 'b']) {
      const p = plan.stops.findIndex((s) => s.order_id === id && s.kind === 'PICKUP');
      const d = plan.stops.findIndex((s) => s.order_id === id && s.kind === 'DROPOFF');
      expect(p).toBeLessThan(d);
    }
    expect(plan.stops).toHaveLength(4);
  });

  it('skips the pickup of an order already picked up', () => {
    const plan = planRoute(rider, [job('a', off(A, 500, 0), off(A, 2000, 0), true)]);
    expect(plan.stops.map((s) => s.kind)).toEqual(['DROPOFF']);
  });

  it('batches two orders from the same area going the same way', () => {
    const existing = [job('a', off(A, 300, 0), off(A, 3000, 0))];
    const r = checkBatch(rider, existing, job('b', off(A, 350, 50), off(A, 3100, 100)), { maxDetourM: 2500, maxPickupGapM: 1500, maxDelayMin: 12 });
    expect(r.compatible).toBe(true);
    expect(r.detour_m).toBeLessThan(1000);
  });

  it('keeps orders apart when the detour is too large', () => {
    const existing = [job('a', off(A, 300, 0), off(A, 4000, 0))];
    const r = checkBatch(rider, existing, job('b', off(A, 300, 0), off(A, -4000, 0)), { maxDetourM: 2500, maxPickupGapM: 1500, maxDelayMin: 12 });
    expect(r.compatible).toBe(false);
  });

  it('keeps orders apart when the pickup is far from the route', () => {
    const existing = [job('a', off(A, 200, 0), off(A, 3000, 0))];
    const r = checkBatch(rider, existing, job('b', off(A, 0, 4000), off(A, 3000, 4000)), { maxDetourM: 2500, maxPickupGapM: 1500, maxDelayMin: 12 });
    expect(r).toMatchObject({ compatible: false, reason: 'pickup too far from current route' });
  });
});

describe('ETA', () => {
  const pickup = off(A, 1000, 0), dropoff = off(A, 4000, 0);
  const now = Date.parse('2026-01-01T10:00:00Z');
  const base = { order_id: 'o', prep_minutes: 15, accepted_at: null, pickup, dropoff, now };

  it('returns no ETA before the restaurant accepts', () => {
    expect(computeEta({ ...base, status: 'PLACED' })).toMatchObject({ eta_minutes: null, confidence: 'none' });
  });
  it('includes remaining prep time while preparing', () => {
    const e = computeEta({ ...base, status: 'ACCEPTED', accepted_at: new Date(now - 5 * 60_000).toISOString() });
    expect(e.stage).toBe('PREPARING');
    expect(e.eta_minutes!).toBeGreaterThan(10);
  });
  it('decreases as the rider approaches', () => {
    const far = computeEta({ ...base, status: 'PICKED_UP', rider: { ...off(A, 1000, 0), last_seen: new Date(now).toISOString() } });
    const close = computeEta({ ...base, status: 'PICKED_UP', rider: { ...off(A, 3500, 0), last_seen: new Date(now).toISOString() } });
    expect(close.eta_minutes!).toBeLessThan(far.eta_minutes!);
    expect(close.confidence).toBe('high');
  });
  it('flags stale locations and lowers confidence', () => {
    const e = computeEta({ ...base, status: 'PICKED_UP', rider: { ...off(A, 2000, 0), last_seen: new Date(now - 30_000).toISOString() } });
    expect(e).toMatchObject({ stale_location: true, confidence: 'medium' });
    expect(e.eta_minutes).not.toBeNull();
  });
  it('refuses to give an ETA once the rider is offline (no invented numbers)', () => {
    const e = computeEta({ ...base, status: 'PICKED_UP', rider: { ...off(A, 2000, 0), last_seen: new Date(now - 90_000).toISOString() } });
    expect(e).toMatchObject({ stale_location: true, confidence: 'none', eta_minutes: null, eta_at: null });
    expect(e.note).toMatch(/no reliable ETA/);
  });
  it('adds the other stops of a batched route', () => {
    const solo = computeEta({ ...base, status: 'READY', rider: { ...A, last_seen: new Date(now).toISOString() } });
    const batched = computeEta({ ...base, status: 'READY', rider: { ...A, last_seen: new Date(now).toISOString() }, co_jobs: [{ order_id: 'x', picked: false, pickup: off(A, 1100, 0), dropoff: off(A, 2500, 0) }] });
    expect(batched.batched).toBe(true);
    expect(batched.eta_minutes!).toBeGreaterThanOrEqual(solo.eta_minutes!);
  });
  it('smooths small fluctuations', () => {
    const next = computeEta({ ...base, status: 'PICKED_UP', rider: { ...off(A, 2000, 0), last_seen: new Date(now).toISOString() } });
    const prev = new Date(new Date(next.eta_at!).getTime() + 10_000).toISOString();
    expect(smoothEta(prev, next.stage, next, now).eta_at).toBe(prev);
  });
  it('moves only halfway to a new estimate that is a little different', () => {
    const next = computeEta({ ...base, status: 'READY', rider: { ...A, last_seen: new Date(now).toISOString() } });
    const at = Date.parse(next.eta_at!);
    expect(Date.parse(smoothEta(new Date(at + 2 * 60_000).toISOString(), next.stage, next, now).eta_at!)).toBe(at + 60_000);
  });
  it('keeps up with a fast rider: at the door it does not promise more minutes', () => {
    let shown = new Date(now + 15 * 60_000).toISOString();
    for (let ping = 0; ping <= 4; ping++) {
      const at = now + ping * 5000;
      const next = computeEta({ ...base, now: at, status: 'PICKED_UP', rider: { ...off(A, 1000 * ping, 0), last_seen: new Date(at).toISOString() } });
      const eta = smoothEta(shown, next.stage, next, at);
      const left = (iso: string) => (Date.parse(iso) - at) / 60_000;
      expect(left(eta.eta_at!), `after ping ${ping}`).toBeLessThanOrEqual(left(next.eta_at!) * 1.2 + 0.5);
      shown = eta.eta_at!;
      if (ping === 4) expect(eta).toMatchObject({ remaining_m: 0, eta_minutes: 1 });
    }
  });
});

describe('surge decision', () => {
  it('keeps the standard radius when supply is ample', () => {
    expect(surgeDecision(1, 0, 20, 0.5)).toMatchObject({ level: 'NORMAL', radius: 5000 });
  });
  it('widens the radius when demand outstrips supply', () => {
    expect(surgeDecision(10, 2, 4, 3).level).toBe('HIGH');
    expect(surgeDecision(10, 2, 4, 3).radius).toBeGreaterThan(5000);
    expect(surgeDecision(3, 0, 3, 0).level).toBe('ELEVATED');
  });
});

describe('idempotency payload normalisation', () => {
  it('hashes equivalent payloads identically regardless of key order', () => {
    expect(requestHash({ restaurant_id: 'r', notes: 'n' } as any)).toBe(requestHash({ notes: 'n', restaurant_id: 'r' } as any));
    expect(requestHash({ restaurant_id: 'r', notes: 'n' } as any)).not.toBe(requestHash({ restaurant_id: 'r', notes: 'm' } as any));
  });
});
