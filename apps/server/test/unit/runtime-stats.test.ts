import { describe, expect, it } from 'vitest';
import { Recent, runtimeStats } from '../../src/lib/runtime-stats';
import { arrivalTimes, PRESETS, PROFILES } from '../../../../scripts/simulator/core';

describe('runtime statistics', () => {
  it('summarise only the newest samples, in bounded memory', () => {
    const r = new Recent(100);
    expect(r.summary()).toEqual({ n: 0, p50: null, p95: null, p99: null, max: null });
    for (let i = 0; i < 5000; i++) r.add(9999);
    for (let i = 1; i <= 100; i++) r.add(i);
    expect(r.summary()).toEqual({ n: 100, p50: 51, p95: 96, p99: 100, max: 100 });
  });

  it('report this process: event loop, memory and database connections', () => {
    expect(runtimeStats()).toMatchObject({ event_loop_p99_ms: expect.any(Number), rss_mb: expect.any(Number), db_pool: { max: expect.any(Number), in_use: expect.any(Number), waiting: 0 } });
  });
});

describe('simulator', () => {
  it('spreads orders evenly, or around a peak, always within the period', () => {
    const even = arrivalTimes(4, 40, 'uniform');
    expect(even).toEqual([0, 10, 20, 30]);
    const peak = arrivalTimes(200, 100, 'peak');
    const between = (a: number, b: number) => peak.filter((t) => t >= a && t < b).length;
    expect(peak).toEqual([...peak].sort((a, b) => a - b));
    expect(Math.max(...peak)).toBeLessThanOrEqual(100);
    expect(between(40, 60)).toBeGreaterThan(3 * between(0, 20)); // the middle fifth against the first
  });

  it('keeps the required presets unchanged, and realistic profiles at 20 to 40 km/h', () => {
    expect(PRESETS.standard).toMatchObject({ riders: 100, orders: 200 });
    expect(PRESETS.eval).toMatchObject({ riders: 100, orders: 300, durationSec: 120, duplicateAcceptProbe: true, lateAcceptProbe: true });
    expect(Object.keys(PROFILES)).toEqual(expect.arrayContaining(['normal', 'lunch', 'dinner', 'scarce', 'silence', 'slow-accept', 'payment-failure', 'cancellation', 'burst', 'viewers', 'worker-restart', 'redis-outage', 'soak']));
    for (const p of Object.values(PROFILES)) expect(p.speedRangeKmh).toEqual([20, 40]);
    for (const k of Object.keys(PROFILES)) expect(PRESETS).not.toHaveProperty(k);
  });
});
