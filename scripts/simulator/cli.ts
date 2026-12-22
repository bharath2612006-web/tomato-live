/**
 * pnpm simulate                      -> standard preset (100 riders, 200 orders)
 * pnpm simulate:eval                 -> 100 riders, 300 orders in 120 s (AccioJob scenario)
 * pnpm simulate -- --preset quick --orders 50 --api http://localhost:4100
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, PRESETS, runSimulation, type Metrics } from './core';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const preset = flag('preset') ?? 'standard';
const p = PRESETS[preset];
if (!p) { console.error(`unknown preset ${preset}; choose one of ${Object.keys(PRESETS).join(', ')}`); process.exit(1); }
const num = (k: string) => (flag(k) !== undefined ? Number(flag(k)) : undefined);
const apiUrl = flag('api') ?? process.env.API_URL ?? 'http://localhost:4100';

async function adminToken() {
  const email = process.env.SIM_ADMIN_EMAIL ?? 'admin@demo.tomato.live';
  const password = process.env.SIM_ADMIN_PASSWORD ?? 'Tomato@123';
  const r = await fetch(`${apiUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) }).catch(() => null);
  if (!r?.ok) return undefined;
  return ((await r.json()) as any).access_token as string;
}

const cfg = {
  ...p,
  apiUrl,
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  ...(num('riders') !== undefined ? { riders: num('riders') } : {}),
  ...(num('orders') !== undefined ? { orders: num('orders') } : {}),
  ...(num('duration') !== undefined ? { durationSec: num('duration') } : {}),
  ...(num('speed') !== undefined ? { riderSpeedMps: num('speed') } : {}),
  ...(num('seed') !== undefined ? { seed: num('seed') } : {}),
  adminToken,
};

console.log(`Tomato Live simulator — preset "${preset}" (${p.description}) against ${apiUrl}`);
let last = 0;
const show = (m: Metrics) => {
  if (Date.now() - last < 5000 && m.phase === 'running') return;
  last = Date.now();
  console.log(`[${String(m.elapsed_s).padStart(3)}s] ${m.phase.padEnd(15)} created=${m.orders_created} paid=${m.payments_verified} ready=${m.orders_ready} offers=${m.offers_seen} assigned=${m.orders_assigned} delivered=${m.orders_delivered} waiting=${m.waiting_for_capacity} pings=${m.location_pings} util=${m.rider_utilization_pct}% double=${m.double_assignments} capViol=${m.capacity_violations} 5xx/neterr=${m.failed_requests}`);
};
// Ctrl-C or kill: stop, then still cancel open orders and take the riders offline. Otherwise the next run's
// orders are offered to riders nobody is driving any more. A second signal quits at once.
const control = { paused: false, stopped: false };
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { if (control.stopped) process.exit(130); control.stopped = true; console.log('stopping: cleaning up this run…'); });
const t = Date.now();
const res = await runSimulation(cfg, show, control);
const m = res.metrics;
const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '../../reports');
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `sim-${preset}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(out, JSON.stringify({ ...res, finished_at: new Date().toISOString(), wall_s: Math.round((Date.now() - t) / 1000) }, null, 2));

const ok = m.double_assignments === 0 && m.capacity_violations === 0 && m.duplicate_accept_extra_success === 0 && m.late_accept_rejected === m.late_accept_probes && m.webhook_probes_rejected === m.webhook_probes && (m.invariants?.ok ?? true);
console.log('\n================ RESULT ================');
console.table({
  'orders created': m.orders_created, 'payments verified': m.payments_verified, 'orders READY (eligible for dispatch)': m.orders_ready,
  'orders assigned': m.orders_assigned, 'orders delivered': m.orders_delivered, 'still waiting for capacity': m.waiting_for_capacity,
  'offers seen / accepted / ignored / rejected': `${m.offers_seen} / ${m.offers_accepted} / ${m.offers_ignored} / ${m.offers_rejected}`,
  'accept 409s (races/expired)': m.accept_conflicts, 'late accepts rejected': `${m.late_accept_rejected}/${m.late_accept_probes}`, 'webhook probes rejected': `${m.webhook_probes_rejected}/${m.webhook_probes}`,
  'duplicate parallel accepts -> extra successes': `${m.duplicate_accept_probes} -> ${m.duplicate_accept_extra_success}`,
  'DOUBLE ASSIGNMENTS': m.double_assignments, 'CAPACITY VIOLATIONS': m.capacity_violations, 'max orders held by one rider': m.max_rider_concurrent,
  'batched assignments': m.batched_assignments, 'location pings (errors)': `${m.location_pings} (${m.location_ping_errors})`,
  'HTTP requests / 5xx+network errors / 429': `${m.http_requests} / ${m.failed_requests} / ${m.rate_limited}`,
  'API latency p50/p95/p99 ms': `${m.latency.api_p50_ms} / ${m.latency.api_p95_ms} / ${m.latency.api_p99_ms}`,
  'location ping p95 ms': m.latency.location_p95_ms,
  'READY->first offer s p50/p95/p99': `${m.ready_to_offer_s.p50} / ${m.ready_to_offer_s.p95} / ${m.ready_to_offer_s.p99}`,
  'READY->assigned s p50/p95/p99': `${m.ready_to_assign_s.p50} / ${m.ready_to_assign_s.p95} / ${m.ready_to_assign_s.p99}`,
  'throughput req/s': m.throughput_rps, 'server invariants': m.invariants ? (m.invariants.ok ? 'ALL ZERO' : JSON.stringify(m.invariants.results.filter((r) => r.violations))) : 'skipped (no admin token)',
});
if (m.errors.length) console.log('errors:', m.errors.slice(0, 10));
console.log(`report: ${out}`);
console.log(ok ? 'CORRECTNESS: PASS' : 'CORRECTNESS: FAIL');
process.exit(ok ? 0 : 1);
