/**
 * Runs simulator profiles against its own throw-away stack and measures the server from the inside.
 *
 *   pnpm bench lunch                            one profile
 *   pnpm bench silence,cancellation             several at once, 55 km apart, sharing one API and worker
 *   pnpm bench eval                             the evaluation scenario
 *   pnpm bench soak --rate 3 --minutes 30       sustained load at a constant rate
 *   pnpm bench eval --server ../old/apps/server the same against another build, for a comparison
 *   pnpm bench eval --replicas 2                two APIs and two workers: cross-instance checks first, then every request
 *                                               goes to an instance picked at random
 *
 * Needs Docker and a build (`pnpm --filter @tomato/server build`). PostgreSQL and Redis start in new containers on free
 * ports, API and worker as local processes. Nothing else is touched, and all of it is removed at the end.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCorrect, PRESETS, PROFILES, runSimulation, type Metrics } from '../simulator/core';

const root = resolve(fileURLToPath(import.meta.url), '../../..');
const require = createRequire(join(root, 'apps/server/package.json'));
type Row = Record<string, any>;
const pg = require('pg') as { Pool: new (o: object) => { query(sql: string): Promise<{ rows: Row[] }>; end(): Promise<void>; on(e: 'error', f: () => void): void } };
const { Redis } = require('ioredis') as { Redis: new (url: string, o: object) => { ping(): Promise<string>; hvals(k: string): Promise<string[]>; info(s: string): Promise<string>; status: string; disconnect(): void; on(e: 'error', f: () => void): void } };

const args = process.argv.slice(2).filter((a) => a !== '--');
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const num = (name: string) => { const v = flag(name); if (v !== undefined && !(Number(v) > 0)) throw new Error(`--${name} needs a number above 0`); return v === undefined ? undefined : Number(v); };
const [rate, minutes, riders, orders, replicas] = [num('rate'), num('minutes'), num('riders'), num('orders'), num('replicas') ?? 1];
const serverDir = resolve(process.env.INIT_CWD ?? process.cwd(), flag('server') ?? join(root, 'apps/server'));
const names = (args[0] ?? 'normal').split(',');
const all: Record<string, (typeof PRESETS)[string]> = { ...PRESETS, ...PROFILES };
for (const n of names) if (!all[n]) { console.error(`unknown profile ${n}; choose from ${Object.keys(all).join(', ')}`); process.exit(2); }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const docker = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const until = async (what: string, fn: () => Promise<unknown>, ms = 60_000) => {
  for (const end = Date.now() + ms; ;) { try { if (await fn()) return; } catch { /* not yet */ } if (Date.now() > end) throw new Error(`${what} did not start`); await sleep(300); }
};
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10 : null; };
const three = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), max: pct(xs, 1) });

const id = `tomato-bench-${process.pid}`;
const [pgPort, redisPort] = [await freePort(), await freePort()];
const apiPorts: number[] = [];
while (apiPorts.length < replicas) apiPorts.push(await freePort());
const apis = apiPorts.map((p) => `http://127.0.0.1:${p}`);
const api = apis[0]!;
const adminPassword = randomBytes(12).toString('hex');
// Only what the server needs: settings from this shell or an .env file must not leak into a measurement.
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', HOST: '127.0.0.1', LOG_LEVEL: 'error',
  API_URL: api, PUBLIC_API_URL: api, DATABASE_URL: `postgres://bench:bench@127.0.0.1:${pgPort}/bench`, REDIS_URL: `redis://127.0.0.1:${redisPort}`,
  JWT_SECRET: randomBytes(32).toString('hex'), WEBHOOK_SECRET: 'whsec_aiopen_r2_test', ADMIN_PASSWORD: adminPassword,
  ENABLE_EVAL_ENDPOINTS: 'true', ENABLE_DEMO_FEATURES: 'true', MOCK_PAYMENTS_ENABLED: 'true', LLM_PROVIDER: 'none',
};
const children: Record<string, ChildProcess> = {};
const start = (what: 'api' | 'worker', i = 0) => { children[what + i] = spawn('node', [`dist/${what}.js`], { cwd: serverDir, env: { ...env, PORT: String(apiPorts[i]) }, stdio: ['ignore', 'ignore', 'inherit'] }); };
const controls = names.map(() => ({ paused: false, stopped: false })); // the simulator sets `stopped` on its own when it ends
let stopping = false;
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  for (const c of Object.values(children)) c.kill('SIGKILL');
  try { docker('rm', '-fv', `${id}-pg`, `${id}-redis`); } catch { /* never created */ }
};
process.on('exit', cleanup);
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { if (stopping) process.exit(130); stopping = true; for (const c of controls) c.stopped = true; console.log('stopping…'); });

console.log(`starting ${id}: PostgreSQL ${pgPort}, Redis ${redisPort}, API ${apiPorts.join(', ')}`);
docker('run', '-d', '--name', `${id}-pg`, '-p', `127.0.0.1:${pgPort}:5432`, '-e', 'POSTGRES_USER=bench', '-e', 'POSTGRES_PASSWORD=bench', '-e', 'POSTGRES_DB=bench',
  'imresamu/postgis:17-3.5-alpine', 'postgres', '-c', 'max_connections=200', '-c', 'shared_buffers=256MB', '-c', 'jit=off');
docker('run', '-d', '--name', `${id}-redis`, '-p', `127.0.0.1:${redisPort}:6379`, 'redis:7.4-alpine', 'redis-server', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction');
await until('PostgreSQL', async () => docker('exec', `${id}-pg`, 'psql', '-h', '127.0.0.1', '-U', 'bench', '-d', 'bench', '-tAc', 'select 1') === '1');
execFileSync('node', ['dist/migrate.js', '--seed'], { cwd: serverDir, env, stdio: ['ignore', 'ignore', 'inherit'] });
const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 });
db.on('error', () => undefined);
await db.query(`update riders set status='OFFLINE'`); // the demo riders would be offered orders that nobody answers
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 0, commandTimeout: 2000 });
redis.on('error', () => undefined);
for (let i = 0; i < replicas; i++) { start('api', i); start('worker', i); }
for (const a of apis) await until('API', async () => (await fetch(`${a}/health/ready`)).ok);
if (replicas > 1) {
  await sleep(2500); // the system page lists an instance after its first heartbeat
  const checks = spawn('node', [join(root, 'scripts/load-tests/multi-checks.mjs')], { env: { ...env, API_NODES: apis.join(',') }, stdio: 'inherit' });
  if (await new Promise((ok) => checks.on('exit', ok)) !== 0) { console.error('cross-instance checks failed'); process.exit(1); }
}

/** Once a second, from outside the server processes. */
const seen = { connections: [] as number[], active: [] as number[], waiting: [] as number[], redisMs: [] as number[], backlog: [] as number[], oldestS: [] as number[], loop: { api: [] as number[], worker: [] as number[] }, rss: { api: [] as number[], worker: [] as number[] }, redisMb: [] as number[] };
let queueLag: Row | null = null, sampling = true;
const sampler = (async () => {
  while (sampling) {
    await Promise.allSettled([
      db.query(`select count(*)::int n, count(*) filter (where state='active')::int active from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()`).then((r) => { seen.connections.push(r.rows[0]!.n); seen.active.push(r.rows[0]!.active); }),
      db.query(`select count(*)::int n, coalesce(max(extract(epoch from clock_timestamp()-created_at)),0)::float8 age from outbox where published_at is null`).then((r) => { seen.backlog.push(r.rows[0]!.n); seen.oldestS.push(r.rows[0]!.age); }),
      (async () => {
        if (redis.status !== 'ready') return;
        const t = performance.now(); await redis.ping(); seen.redisMs.push(performance.now() - t);
        seen.redisMb.push(Number(/used_memory:(\d+)/.exec(await redis.info('memory'))![1]) / 1048576);
        for (const kind of ['api', 'worker'] as const) for (const v of await redis.hvals(`heartbeats:${kind}`)) {
          const b = JSON.parse(v).runtime; if (!b) continue;
          seen.loop[kind].push(b.event_loop_p99_ms); seen.rss[kind].push(b.rss_mb); seen.waiting.push(b.db_pool.waiting);
          if (b.queue_lag_ms?.n) queueLag = b.queue_lag_ms;
        }
      })(),
    ]);
    await sleep(1000);
  }
})();

const notes: string[] = [];
const fault = async (name: string, atS: number) => {
  await sleep(atS * 1000);
  const say = (s: string) => { notes.push(`${Math.round((Date.now() - began) / 1000)} s: ${s}`); console.log(`>>> ${s}`); };
  if (name === 'worker-restart') { children.worker0!.kill('SIGKILL'); say('worker killed'); await sleep(10_000); start('worker'); say('worker started again'); }
  if (name === 'redis-outage') { docker('stop', '-t', '1', `${id}-redis`); say('Redis stopped'); await sleep(10_000); docker('start', `${id}-redis`); say('Redis started again'); }
};
const began = Date.now();
const adminToken = async () => ((await (await fetch(`${api}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@demo.tomato.live', password: adminPassword }) })).json()) as Row).access_token as string;
const configOf = (n: string) => {
  const p = all[n]!;
  const durationSec = minutes ? minutes * 60 : p.durationSec;
  return { ...p, durationSec, ...(riders ? { riders } : {}), ...(orders ? { orders } : rate ? { orders: Math.round(rate * durationSec!) } : {}) };
};
let shown = 0;
const latest = new Map<string, Metrics>();
const results = await Promise.all(names.map((n, i) => {
  void (n === 'worker-restart' || n === 'redis-outage' ? fault(n, configOf(n).durationSec! / 2) : undefined);
  return runSimulation({ ...configOf(n), apiUrl: api, apiUrls: apis, webhookSecret: env.WEBHOOK_SECRET, adminToken, center: { lat: 12.9716 + i * 0.5, lng: 77.5946 } }, (m) => {
    latest.set(n, m);
    if (Date.now() - shown < 10_000) return;
    shown = Date.now();
    for (const [k, x] of latest) console.log(`[${x.elapsed_s}s] ${k} ${x.phase}: created ${x.orders_created}, ready ${x.orders_ready}, assigned ${x.orders_assigned}, delivered ${x.orders_delivered}, cancelled ${x.orders_cancelled}, waiting ${x.waiting_for_capacity}, failed requests ${x.failed_requests}`);
  }, controls[i]);
}));
await until('the outbox', async () => (await db.query(`select count(*)::int n from outbox where published_at is null`)).rows[0]!.n === 0, 30_000).catch(() => notes.push('the outbox was not empty 30 s after the end'));
sampling = false; await sampler;

const ms = async (sql: string) => three((await db.query(sql)).rows.map((r) => Number(r.ms)));
const first = `with f as (select o.id, o.ready_at, (select min(created_at) from dispatch_offers d where d.order_id=o.id) offered,
  (select min(responded_at) from dispatch_offers d where d.order_id=o.id and d.status='ACCEPTED') accepted from orders o where o.ready_at is not null)`;
const waited = `exists (select 1 from dispatch_events e where e.order_id=f.id and e.type='no_rider' and e.created_at <= f.offered)`;
const invariants = (await (await fetch(`${api}/api/ops/invariants`, { headers: { authorization: `Bearer ${await adminToken()}` } })).json()) as { ok: boolean; results: Row[] };
const server = {
  ready_to_first_offer_ms: { rider_available: await ms(`${first} select extract(epoch from offered-ready_at)*1000 ms from f where offered is not null and not ${waited}`), waited_for_a_rider: await ms(`${first} select extract(epoch from offered-ready_at)*1000 ms from f where offered is not null and ${waited}`) },
  ready_to_assigned_ms: await ms(`${first} select extract(epoch from accepted-ready_at)*1000 ms from f where accepted is not null`),
  offer_to_accept_ms: await ms(`select extract(epoch from responded_at-created_at)*1000 ms from dispatch_offers where status='ACCEPTED'`),
  outbox_lag_ms: await ms(`select extract(epoch from published_at-created_at)*1000 ms from outbox where published_at is not null`),
  queue_lag_ms: queueLag,
  outbox: { most_waiting: pct(seen.backlog, 1), oldest_s: pct(seen.oldestS, 1), left_unpublished: (await db.query(`select count(*)::int n from outbox where published_at is null`)).rows[0]!.n, failed: (await db.query(`select count(*)::int n from outbox o where to_jsonb(o)->>'failed_at' is not null`)).rows[0]!.n },
  offers: Object.fromEntries((await db.query(`select status, count(*)::int n from dispatch_offers group by 1 order by 1`)).rows.map((r) => [r.status, r.n])),
  offer_kinds: Object.fromEntries((await db.query(`select coalesce(decision->>'tier', 'not recorded') tier, count(*)::int n from dispatch_offers where status='ACCEPTED' group by 1 order by 1`)).rows.map((r) => [r.tier, r.n])),
  database: { connections_max: pct(seen.connections, 1), active: three(seen.active), requests_waiting_for_a_connection_max: pct(seen.waiting, 1) },
  redis: { ping_ms: three(seen.redisMs), memory_mb: { first: pct(seen.redisMb.slice(0, 3), 0.5), last: pct(seen.redisMb.slice(-3), 0.5) } },
  event_loop_p99_ms: { api: three(seen.loop.api), worker: three(seen.loop.worker) },
  memory_mb: Object.fromEntries((['api', 'worker'] as const).map((k) => [k, { first: seen.rss[k][0] ?? null, highest: pct(seen.rss[k], 1), last: seen.rss[k].at(-1) ?? null }])),
  invariants: Object.fromEntries(invariants.results.map((r) => [r.name, r.violations])),
};
const git = (...a: string[]) => { try { return execFileSync('git', ['-C', serverDir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const correct = invariants.ok && results.every((r) => isCorrect(r.metrics)) && server.outbox.left_unpublished === 0;
const report = {
  profiles: names, correct, notes,
  commit: git('rev-parse', '--short', 'HEAD') || null, uncommitted_changes: git('status', '--porcelain', '--untracked-files=no') !== '',
  started_at: new Date(began).toISOString(), wall_s: Math.round((Date.now() - began) / 1000),
  machine: { cpu: cpus()[0]!.model, cores: cpus().length, memory_gb: Math.round(totalmem() / 2 ** 30), os: `${process.platform} ${release()}`, node: process.version, setup: `${replicas} API and ${replicas} worker process(es), PostgreSQL and Redis in Docker, load generator on the same machine, no road routing` },
  server, runs: results.map((r) => ({ config: r.config, metrics: { ...r.metrics, history: undefined }, unfinished: r.orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') })),
};
for (const [i, r] of results.entries()) {
  const { config: c, metrics: m } = r;
  console.log(`\n=== ${names[i]}: ${c.riders} riders, ${c.orders} orders in ${c.durationSec} s, ${c.speedRangeKmh ? `${c.speedRangeKmh.join('-')} km/h` : `${c.riderSpeedMps} m/s (accelerated)`} (${m.phase}; seen from the load generator)`);
  console.table({
    'created / paid / ready': `${m.orders_created} / ${m.payments_verified} / ${m.orders_ready}`, 'assigned / delivered / cancelled / waiting': `${m.orders_assigned} / ${m.orders_delivered} / ${m.orders_cancelled} / ${m.waiting_for_capacity}`,
    'double assignments / over capacity / duplicate orders': `${m.double_assignments} / ${m.capacity_violations} / ${m.duplicate_orders}`,
    'late accepts rejected': `${m.late_accept_rejected} of ${m.late_accept_probes}`, 'bad webhooks rejected': `${m.webhook_probes_rejected} of ${m.webhook_probes}`,
    'requests / failed / 429': `${m.http_requests} / ${m.failed_requests} / ${m.rate_limited}`, 'requests per second': m.throughput_rps,
    'API p50/p95/p99 ms': `${m.latency.api_p50_ms} / ${m.latency.api_p95_ms} / ${m.latency.api_p99_ms}`, 'location p50/p95/p99 ms': `${m.latency.location_p50_ms} / ${m.latency.location_p95_ms} / ${m.latency.location_p99_ms}`,
    ...(m.tracking.streams_opened ? { 'tracking streams opened / reconnected / told the end': `${m.tracking.streams_opened} / ${m.tracking.streams_reconnected} / ${m.tracking.streams_told_end}`,
      'request -> status event p50/p95/p99 ms': Object.values(m.tracking.status_ms).join(' / '), 'ping -> position event p50/p95/p99 ms': Object.values(m.tracking.location_ms).join(' / '), 'ping -> new ETA p50/p95/p99 ms': Object.values(m.tracking.eta_ms).join(' / ') } : {}),
    'load generator event loop p99 ms': m.client_event_loop_p99_ms,
  });
  if (m.errors.length) console.log('errors:', m.errors.slice(0, 8));
}
console.log('\n=== server (database clock and server processes)'); console.dir(server, { depth: 4, breakLength: 160 });
if (notes.length) console.log('notes:', notes);
mkdirSync(join(root, 'reports'), { recursive: true });
const out = join(root, 'reports', `bench-${names.join('+')}-${report.started_at.replace(/[:.]/g, '-')}.json`);
writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`report: ${out}\nCORRECTNESS: ${correct ? 'PASS' : 'FAIL'}`);
redis.disconnect(); await db.end();
cleanup();
process.exit(correct ? 0 : 1);
