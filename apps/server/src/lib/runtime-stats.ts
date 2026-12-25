import { monitorEventLoopDelay } from 'node:perf_hooks';
import { config } from '../config';
import { pool } from '../db/pool';

/** Percentiles over the newest `size` samples. */
export class Recent {
  private readonly samples: number[] = [];
  private next = 0;
  constructor(private readonly size = 1000) {}
  add(x: number) { this.samples[this.next] = x; this.next = (this.next + 1) % this.size; }
  summary() {
    const s = [...this.samples].sort((a, b) => a - b);
    const at = (p: number) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10 : null);
    return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
  }
}

const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

/** Published with the heartbeat every 5 s. The event loop figure covers the time since the previous call. */
export function runtimeStats() {
  const p99 = loop.percentile(99) / 1e6;
  loop.reset();
  return {
    event_loop_p99_ms: Number.isFinite(p99) ? Math.round(p99 * 10) / 10 : 0,
    rss_mb: Math.round(process.memoryUsage.rss() / 1048576),
    db_pool: { max: config.DATABASE_POOL_MAX, in_use: pool.totalCount - pool.idleCount, waiting: pool.waitingCount },
  };
}
