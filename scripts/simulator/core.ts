/**
 * Tomato Live simulator. Drives the system ONLY through public HTTP endpoints,
 * exactly like an external evaluator: actors -> orders (Idempotency-Key) ->
 * signed payment webhooks -> restaurant ACCEPTED/READY -> riders ping every
 * few seconds, poll offers, accept (with configurable probability), move,
 * pick up and deliver. Correctness is checked from the client side (every
 * 200 OK accept is recorded) and, when an admin token is available, from the
 * server invariant queries.
 */
import { createHmac, randomUUID } from 'node:crypto';

export type SimConfig = {
  apiUrl: string;
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  durationSec: number;           // orders arrive uniformly over this window
  riderCapacity: number;
  riderSpeedMps: number;         // simulated speed along the road path (fast-forward for demos)
  pingIntervalSec: number;       // location ping period (brief: 5s)
  acceptProbability: number;     // chance a rider accepts an offer (else ignores -> expiry)
  rejectProbability: number;     // chance a rider explicitly rejects
  paymentSuccessProbability: number;
  prepSeconds: [number, number]; // restaurant prep time range (simulated)
  riderOfflineProbability: number; // chance a rider goes silent for 70s at some point
  center: { lat: number; lng: number };
  radiusM: number;
  seed: number;
  webhookSecret: string;
  /** Fetched when needed at the end: access tokens live 15 minutes, a run can be longer. */
  adminToken?: () => Promise<string | undefined>;
  /** Cancel the run's leftover in-flight orders and take its riders offline once results are recorded (default true). */
  cleanupAtEnd?: boolean;
  lateAcceptProbe: boolean;      // try to accept some offers after they expire (must 409)
  duplicateAcceptProbe: boolean; // fire parallel duplicate accepts (must yield exactly one assignment)
  paymentSecurityProbe: boolean; // forged / stale / tampered / replayed / second-event webhooks (all must be rejected)
  graceSec: number;              // keep running after arrivals end, until all settle or this elapses
  actorsProvider?: (n: { riders: number; restaurants: number; customers: number; near: { lat: number; lng: number }; rider_capacity: number }) => Promise<Actors>;
};

export type Actor = { id: string; token: string; capacity?: number; location?: { lat: number; lng: number } };
export type Actors = { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };

export const PRESETS: Record<string, Partial<SimConfig> & { label: string; description: string }> = {
  quick: { label: 'Quick demo', description: '10 riders, 20 orders over 40 s', riders: 10, restaurants: 4, customers: 20, orders: 20, durationSec: 40, riderSpeedMps: 95 },
  standard: { label: 'Standard simulation', description: '100 riders, 200 orders over 120 s', riders: 100, restaurants: 10, customers: 200, orders: 200, durationSec: 120 },
  eval: { label: 'AccioJob evaluation', description: '100 riders, 300 orders in 120 s, capacity 2', riders: 100, restaurants: 10, customers: 200, orders: 300, durationSec: 120, duplicateAcceptProbe: true, lateAcceptProbe: true },
  peak: { label: 'Peak hour', description: 'High demand, limited riders (40 riders, 250 orders)', riders: 40, restaurants: 12, customers: 200, orders: 250, durationSec: 90 },
  shortage: { label: 'Rider shortage', description: 'More orders than capacity (15 riders, 120 orders)', riders: 15, restaurants: 6, customers: 100, orders: 120, durationSec: 60 },
  timeout: { label: 'Offer timeout', description: 'Riders ignore 40% of offers (30 s expiry, then next rider)', riders: 30, restaurants: 6, customers: 60, orders: 60, durationSec: 60, acceptProbability: 0.6, lateAcceptProbe: true },
  concurrency: { label: 'Concurrency stress', description: 'Parallel duplicate accepts and late accepts on every offer', riders: 60, restaurants: 8, customers: 150, orders: 200, durationSec: 60, duplicateAcceptProbe: true, lateAcceptProbe: true },
  batching: { label: 'Batching demonstration', description: 'Few riders, clustered restaurants and customers', riders: 8, restaurants: 2, customers: 30, orders: 30, durationSec: 40, radiusM: 900, riderSpeedMps: 40 },
  payments: { label: 'Payment security', description: '20% failed payments; forged, stale, tampered and replayed webhooks on every 2nd order', riders: 10, restaurants: 3, customers: 20, orders: 20, durationSec: 30, paymentSuccessProbability: 0.8, paymentSecurityProbe: true },
};

export const DEFAULTS: Omit<SimConfig, 'apiUrl' | 'webhookSecret'> = {
  riders: 100, restaurants: 10, customers: 200, orders: 300, durationSec: 120, riderCapacity: 2,
  riderSpeedMps: 150, pingIntervalSec: 5, acceptProbability: 0.95, rejectProbability: 0.02, paymentSuccessProbability: 1,
  prepSeconds: [3, 8], riderOfflineProbability: 0, center: { lat: 12.9716, lng: 77.5946 }, radiusM: 3000, seed: 42,
  lateAcceptProbe: false, duplicateAcceptProbe: false, paymentSecurityProbe: false, graceSec: 240,
};

// --- utilities ---------------------------------------------------------------
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;
function dist(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function step(a: { lat: number; lng: number }, b: { lat: number; lng: number }, m: number) {
  const d = dist(a, b);
  if (d <= m) return { ...b };
  const f = m / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}
type Nav = { stops: string; target: string | null; line: Array<{ lat: number; lng: number }> };
/** Advance m metres along the remaining path (consumed in place), then straight to the stop itself. */
function drive(a: { lat: number; lng: number }, line: Nav['line'], end: { lat: number; lng: number }, m: number) {
  let pos = a;
  while (m > 0) {
    const to = line[0] ?? end;
    const d = dist(pos, to);
    if (d > m) return step(pos, to, m);
    pos = { ...to };
    m -= d;
    if (!line.length) break;
    line.shift();
  }
  return pos;
}
function jitter(c: { lat: number; lng: number }, r: number, rnd: () => number) {
  const rr = r * Math.sqrt(rnd()), t = 2 * Math.PI * rnd();
  return { lat: c.lat + (rr * Math.cos(t)) / 111320, lng: c.lng + (rr * Math.sin(t)) / (111320 * Math.cos(rad(c.lat))) };
}
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
};

export type Metrics = ReturnType<typeof emptyMetrics>;
function emptyMetrics() {
  return {
    phase: 'starting' as string,
    started_at: new Date().toISOString(),
    elapsed_s: 0,
    orders_created: 0,
    idempotent_replays_ok: 0,
    payments_verified: 0,
    payments_failed: 0,
    orders_accepted_by_restaurant: 0,
    orders_ready: 0,
    offers_seen: 0,
    offers_accepted: 0,
    offers_ignored: 0,
    offers_rejected: 0,
    foreign_offers_declined: 0,   // offers for orders outside this run (e.g. a live demo order), handed back
    accept_conflicts: 0,          // 409 on accept (expired / already taken) - expected under races
    late_accept_probes: 0,
    late_accept_rejected: 0,      // must equal probes
    duplicate_accept_probes: 0,
    duplicate_accept_extra_success: 0, // must be 0
    webhook_probes: 0,
    webhook_probes_rejected: 0,   // must equal webhook_probes
    orders_assigned: 0,
    orders_picked_up: 0,
    orders_delivered: 0,
    orders_cancelled: 0,
    /** Orders still in flight when the run ended, cancelled afterwards so no orphans remain (not part of the results). */
    cancelled_at_end: 0,
    waiting_for_capacity: 0,
    /** Trips to a stop driven along a routed road path / in a straight line (no route available). */
    road_routes: 0,
    straight_routes: 0,
    location_pings: 0,
    location_ping_errors: 0,
    failed_requests: 0,
    http_requests: 0,
    rate_limited: 0,
    double_assignments: 0,
    capacity_violations: 0,
    batched_assignments: 0,
    max_rider_concurrent: 0,
    rider_utilization_pct: 0,
    latency: { api_p50_ms: null as number | null, api_p95_ms: null as number | null, api_p99_ms: null as number | null, location_p95_ms: null as number | null },
    ready_to_offer_s: { p50: null as number | null, p95: null as number | null, p99: null as number | null },
    ready_to_assign_s: { p50: null as number | null, p95: null as number | null, p99: null as number | null },
    throughput_rps: 0,
    /** Sampled every 3 s (max 200 points) so a viewer joining mid-run sees the whole curve. */
    history: [] as Array<{ t: number; created: number; assigned: number; delivered: number; waiting: number }>,
    invariants: null as null | { ok: boolean; results: Array<{ name: string; violations: number }> },
    errors: [] as string[],
  };
}

export type Control = { paused: boolean; stopped: boolean };

export async function runSimulation(cfgIn: Partial<SimConfig> & { apiUrl: string; webhookSecret: string }, onProgress?: (m: Metrics) => void, control: Control = { paused: false, stopped: false }) {
  const cfg = { ...DEFAULTS, ...cfgIn } as SimConfig;
  const rnd = rng(cfg.seed);
  const m = emptyMetrics();
  const apiLat: number[] = [];
  const locLat: number[] = [];
  const t0 = Date.now();

  const http = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
    const s = performance.now();
    m.http_requests++;
    try {
      const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
      const res = await fetch(cfg.apiUrl + path, {
        method,
        headers: { ...(raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: raw,
      });
      const text = await res.text();
      const ms = performance.now() - s;
      (path.endsWith('/location') ? locLat : apiLat).push(ms);
      if (res.status === 429) m.rate_limited++;
      if (res.status >= 500) { m.failed_requests++; if (m.errors.length < 20) m.errors.push(`${method} ${path} -> ${res.status}`); }
      let data: any = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, data };
    } catch (e: any) {
      m.failed_requests++;
      if (m.errors.length < 20) m.errors.push(`${method} ${path} -> ${e?.message}`);
      return { status: 0, data: null };
    }
  };
  const until = async (fn: () => boolean) => { while (!fn()) await sleep(200); };
  const waitIfPaused = async () => { while (control.paused && !control.stopped) await sleep(200); };

  // 1) Actors
  m.phase = 'creating actors';
  onProgress?.(m);
  const req = { riders: cfg.riders, restaurants: cfg.restaurants, customers: cfg.customers, near: cfg.center, rider_capacity: cfg.riderCapacity };
  let actors: Actors;
  if (cfg.actorsProvider) actors = await cfg.actorsProvider(req);
  else {
    const r = await http('POST', '/api/eval/actors', undefined, { ...req, radius_m: cfg.radiusM });
    if (r.status !== 201) throw new Error(`eval actors failed: ${r.status} ${JSON.stringify(r.data)}`);
    actors = r.data;
  }

  type RiderState = {
    a: Actor; pos: { lat: number; lng: number }; nav: Nav | null; holding: Map<string, OrderState>; silentUntil: number; seenOffers: Set<string>;
  };
  type OrderState = {
    id: string; total: number; customer: Actor; restaurant: Actor; status: string;
    pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number }; readyAt?: number; firstOfferAt?: number; assignedAt?: number; rider?: string;
  };
  const riders: RiderState[] = actors.riders.map((a) => ({ a, pos: a.location ?? jitter(cfg.center, cfg.radiusM, rnd), nav: null, holding: new Map(), silentUntil: 0, seenOffers: new Set() }));
  const orders = new Map<string, OrderState>();
  const acceptedBy = new Map<string, string>(); // order -> rider (first successful accept)

  const progress = setInterval(() => {
    m.elapsed_s = Math.round((Date.now() - t0) / 1000);
    m.latency = { api_p50_ms: pct(apiLat, 50), api_p95_ms: pct(apiLat, 95), api_p99_ms: pct(apiLat, 99), location_p95_ms: pct(locLat, 95) };
    m.throughput_rps = Math.round((m.http_requests / Math.max(1, m.elapsed_s)) * 10) / 10;
    const held = riders.reduce((s, r) => s + r.holding.size, 0);
    m.rider_utilization_pct = Math.round((held / Math.max(1, riders.length * cfg.riderCapacity)) * 1000) / 10;
    m.waiting_for_capacity = [...orders.values()].filter((o) => o.status === 'READY' && !o.rider).length;
    // Live estimate from client-observed times (offer seen on the rider's next poll); replaced by
    // server timestamps from each order's timeline when the run completes.
    const live = [...orders.values()].filter((o) => o.readyAt);
    const toOffer = live.filter((o) => o.firstOfferAt).map((o) => (o.firstOfferAt! - o.readyAt!) / 1000);
    const toAssign = live.filter((o) => o.assignedAt).map((o) => (o.assignedAt! - o.readyAt!) / 1000);
    m.ready_to_offer_s = { p50: pct(toOffer, 50), p95: pct(toOffer, 95), p99: pct(toOffer, 99) };
    m.ready_to_assign_s = { p50: pct(toAssign, 50), p95: pct(toAssign, 95), p99: pct(toAssign, 99) };
    if (m.elapsed_s % 3 === 0 && m.history.at(-1)?.t !== m.elapsed_s) {
      m.history.push({ t: m.elapsed_s, created: m.orders_created, assigned: m.orders_assigned, delivered: m.orders_delivered, waiting: m.waiting_for_capacity });
      if (m.history.length > 200) m.history.splice(0, m.history.length - 200);
    }
    onProgress?.(m);
  }, 1000);

  // 2) Rider loops: ping location, poll offers, move, pick up, deliver.
  const riderLoop = async (r: RiderState) => {
    let lastPing = 0;
    const goesOffline = rnd() < cfg.riderOfflineProbability;
    const offlineAt = Date.now() + rnd() * cfg.durationSec * 1000;
    let wentOffline = false;
    while (!control.stopped) {
      await waitIfPaused();
      const now = Date.now();
      if (goesOffline && !wentOffline && now > offlineAt) { r.silentUntil = now + 70_000; wentOffline = true; }
      const silent = now < r.silentUntil;

      // Move toward next stop on our own route (nearest pending stop).
      const tick = 1000;
      const targets: Array<{ o: OrderState; kind: 'pickup' | 'dropoff'; p: { lat: number; lng: number } }> = [];
      for (const o of r.holding.values()) targets.push(o.status === 'PICKED_UP' ? { o, kind: 'dropoff', p: o.dropoff } : { o, kind: 'pickup', p: o.pickup });
      targets.sort((x, y) => dist(r.pos, x.p) - dist(r.pos, y.p));
      // Ask the API for directions whenever our set of stops changes, and drive that road path, so the
      // marker, the planned stop order and the ETA all describe the same trip.
      const stops = targets.map((t) => `${t.o.id}:${t.kind}`).sort().join();
      if (targets.length && !silent && r.nav?.stops !== stops) {
        const n = await http('GET', `/api/riders/${r.a.id}/navigation`, r.a.token);
        const s = n.data?.next_stop;
        const line = (n.data?.path?.coordinates ?? []).map(([lng, lat]: [number, number]) => ({ lat, lng }));
        r.nav = { stops, target: s ? `${s.order_id}:${String(s.kind).toLowerCase()}` : null, line: line.slice(1) };
        if (n.data?.path?.basis === 'road_route') m.road_routes++; else m.straight_routes++;
      }
      const next = targets.find((t) => `${t.o.id}:${t.kind}` === r.nav?.target) ?? targets[0];
      if (next && !silent) r.pos = drive(r.pos, r.nav?.line ?? [], next.p, cfg.riderSpeedMps * (tick / 1000));

      if (!silent && now - lastPing >= cfg.pingIntervalSec * 1000) {
        lastPing = now;
        const res = await http('POST', `/api/riders/${r.a.id}/location`, r.a.token, { lat: r.pos.lat, lng: r.pos.lng, recorded_at: new Date().toISOString() });
        if (res.status === 202) m.location_pings++; else m.location_ping_errors++;
        // Stops are confirmed only at the reported position.
        if (next && dist(r.pos, next.p) < 60) {
          if (next.kind === 'pickup' && next.o.status === 'READY') {
            const s = await http('POST', `/api/orders/${next.o.id}/status`, r.a.token, { status: 'PICKED_UP' });
            if (s.status === 200) { next.o.status = 'PICKED_UP'; m.orders_picked_up++; }
          } else if (next.kind === 'dropoff' && next.o.status === 'PICKED_UP') {
            const s = await http('POST', `/api/orders/${next.o.id}/status`, r.a.token, { status: 'DELIVERED' });
            if (s.status === 200) { next.o.status = 'DELIVERED'; m.orders_delivered++; r.holding.delete(next.o.id); }
          }
        }
      }

      if (!silent && r.holding.size < cfg.riderCapacity) {
        const res = await http('GET', `/api/riders/${r.a.id}/offers`, r.a.token);
        for (const off of res.data?.offers ?? []) {
          if (r.seenOffers.has(off.offer_id)) continue;
          r.seenOffers.add(off.offer_id);
          if (orders.has(off.order_id)) m.offers_seen++;
          const o = orders.get(off.order_id);
          if (o && !o.firstOfferAt) o.firstOfferAt = Date.now();
          void handleOffer(r, off, o);
        }
      }
      await sleep(tick);
    }
  };

  const handleOffer = async (r: RiderState, off: { offer_id: string; order_id: string; batch?: boolean }, o?: OrderState) => {
    // Simulated riders only carry this run's orders. Real customers' (or another run's) orders that
    // the dispatcher offers to a nearby sim rider are declined through the real reject endpoint, so
    // dispatch moves on to the next rider instead of stranding the order with a rider that vanishes
    // when the run ends. Not counted in this run's metrics.
    if (!o) {
      await http('POST', `/api/riders/${r.a.id}/offers/${off.offer_id}/reject`, r.a.token, {});
      m.foreign_offers_declined++;
      return;
    }
    const roll = rnd();
    if (roll < cfg.rejectProbability) {
      await http('POST', `/api/riders/${r.a.id}/offers/${off.offer_id}/reject`, r.a.token, {});
      m.offers_rejected++;
      return;
    }
    if (roll > cfg.acceptProbability) {
      m.offers_ignored++;
      if (cfg.lateAcceptProbe) {
        // Accept after the 30s window: must be rejected with 409 OFFER_EXPIRED.
        await sleep(31_500);
        m.late_accept_probes++;
        const late = await http('POST', `/api/riders/${r.a.id}/offers/${off.offer_id}/accept`, r.a.token);
        if (late.status === 409) m.late_accept_rejected++;
        else if (late.status === 200) { m.errors.push(`late accept succeeded for offer ${off.offer_id}`); }
      }
      return;
    }
    await sleep(300 + rnd() * 1200);
    const path = `/api/riders/${r.a.id}/offers/${off.offer_id}/accept`;
    const attempts = cfg.duplicateAcceptProbe ? 3 : 1;
    const results = await Promise.all(Array.from({ length: attempts }, () => http('POST', path, r.a.token)));
    if (cfg.duplicateAcceptProbe) m.duplicate_accept_probes += attempts - 1;
    const fresh = results.filter((x) => x.status === 200 && !x.data?.idempotent_replay);
    if (fresh.length > 1) m.duplicate_accept_extra_success += fresh.length - 1;
    const ok = results.find((x) => x.status === 200);
    if (!ok) { m.accept_conflicts++; return; }
    const orderId = ok.data.order_id as string;
    const prev = acceptedBy.get(orderId);
    if (prev && prev !== r.a.id) m.double_assignments++;
    acceptedBy.set(orderId, r.a.id);
    m.offers_accepted++;
    m.orders_assigned++;
    if (off.batch) m.batched_assignments++;
    const st = o ?? orders.get(orderId);
    if (st) { st.rider = r.a.id; st.assignedAt = Date.now(); r.holding.set(orderId, st); }
    if (r.holding.size > cfg.riderCapacity) m.capacity_violations++;
    m.max_rider_concurrent = Math.max(m.max_rider_concurrent, r.holding.size);
  };

  // 3) Order lifecycle per order (customer + payment provider + restaurant).
  const orderFlow = async (i: number) => {
    const customer = actors.customers[i % actors.customers.length]!;
    const restaurant = actors.restaurants[Math.floor(rnd() * actors.restaurants.length)]!;
    const key = randomUUID();
    const body = { restaurant_id: restaurant.id, items: undefined, notes: `sim order ${i}` };
    const c = await http('POST', '/api/orders', customer.token, body, { 'idempotency-key': key });
    if (c.status !== 201) return;
    m.orders_created++;
    // Client retry with the same key must return the same order.
    if (i % 25 === 0) {
      const again = await http('POST', '/api/orders', customer.token, body, { 'idempotency-key': key });
      if (again.status === 201 && again.data?.id === c.data.id) m.idempotent_replays_ok++;
      else m.errors.push(`idempotent replay mismatch for order ${c.data.id}`);
    }
    const o: OrderState = { id: c.data.id, total: c.data.total, customer, restaurant, status: 'PLACED', pickup: c.data.pickup, dropoff: c.data.dropoff };
    orders.set(o.id, o);

    await sleep(200 + rnd() * 600);
    const paid = rnd() < cfg.paymentSuccessProbability;
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: paid ? 'payment.succeeded' : 'payment.failed', data: { order_id: o.id, amount: o.total } });
    const t = Math.floor(Date.now() / 1000);
    const signWith = (secret: string, ts: number, body: string) => `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
    const sig = signWith(cfg.webhookSecret, t, raw);
    const probing = cfg.paymentSecurityProbe && paid && i % 2 === 0;
    const probe = async (label: string, body: string, signature: string, expect: number[]) => {
      m.webhook_probes++;
      const r = await http('POST', '/api/payments/webhook', undefined, body, { 'x-signature': signature });
      if (expect.includes(r.status)) m.webhook_probes_rejected++;
      else if (m.errors.length < 20) m.errors.push(`webhook probe "${label}" returned ${r.status}`);
    };
    if (probing) {
      // Before the genuine event: none of these may mark the order paid.
      await probe('forged', raw, signWith('whsec_wrong_secret', t, raw), [401]);
      await probe('stale', raw, signWith(cfg.webhookSecret, t - 600, raw), [401]);
      await probe('tampered amount', raw.replace(`"amount":${o.total}`, `"amount":${o.total - 1}`), sig, [401]);
    }
    const w = await http('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sig });
    if (probing && w.status === 200) {
      await probe('replay', raw, sig, [409]);
      const second = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
      await probe('second event for paid order', second, signWith(cfg.webhookSecret, Math.floor(Date.now() / 1000), second), [409]);
    }
    if (!paid || w.status !== 200) {
      m.payments_failed++;
      const cx = await http('POST', `/api/orders/${o.id}/status`, customer.token, { status: 'CANCELLED', reason: 'payment failed' });
      if (cx.status === 200) { o.status = 'CANCELLED'; m.orders_cancelled++; }
      return;
    }
    m.payments_verified++;
    await sleep(200 + rnd() * 800);
    const acc = await http('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'ACCEPTED' });
    if (acc.status !== 200) return;
    m.orders_accepted_by_restaurant++;
    o.status = 'ACCEPTED';
    const [lo, hi] = cfg.prepSeconds;
    await sleep((lo + rnd() * (hi - lo)) * 1000);
    await waitIfPaused();
    const rd = await http('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'READY' });
    if (rd.status === 200) { o.status = 'READY'; o.readyAt = Date.now(); m.orders_ready++; }
  };

  m.phase = 'running';
  const riderLoops = riders.map((r) => riderLoop(r));
  const flows: Promise<void>[] = [];
  const gap = (cfg.durationSec * 1000) / Math.max(1, cfg.orders);
  for (let i = 0; i < cfg.orders && !control.stopped; i++) {
    await waitIfPaused();
    flows.push(orderFlow(i));
    await sleep(gap);
  }
  let stoppedByUser = control.stopped; // the loop above exits early only on a user stop
  await Promise.all(flows);

  // 4) Settle: keep riders moving until everything paid is delivered (or grace ends).
  m.phase = 'settling';
  const settleEnd = Date.now() + cfg.graceSec * 1000;
  const live = () => [...orders.values()].filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED' && o.status !== 'PLACED');
  while (!control.stopped && Date.now() < settleEnd && live().length) await sleep(500);
  stoppedByUser ||= control.stopped; // a stop during settling also truncates the run
  control.stopped = true;              // from here on, only to end the rider loops
  await Promise.allSettled(riderLoops);
  clearInterval(progress);

  // 5) Server-side timings + invariants (black-box: timeline endpoint as the restaurant).
  m.phase = 'verifying';
  onProgress?.(m);
  const toOffer: number[] = [];
  const toAssign: number[] = [];
  const list = [...orders.values()];
  for (let i = 0; i < list.length; i += 20) {
    await Promise.all(list.slice(i, i + 20).map(async (o) => {
      const tl = await http('GET', `/api/orders/${o.id}/timeline`, o.restaurant.token);
      const ready = tl.data?.history?.find((h: any) => h.to_status === 'READY')?.created_at;
      const first = tl.data?.dispatch?.find((d: any) => d.type === 'offer_created')?.created_at;
      const acc = tl.data?.dispatch?.find((d: any) => d.type === 'offer_accepted')?.created_at;
      if (ready && first) toOffer.push((new Date(first).getTime() - new Date(ready).getTime()) / 1000);
      if (ready && acc) toAssign.push((new Date(acc).getTime() - new Date(ready).getTime()) / 1000);
    }));
  }
  m.ready_to_offer_s = { p50: pct(toOffer, 50), p95: pct(toOffer, 95), p99: pct(toOffer, 99) };
  m.ready_to_assign_s = { p50: pct(toAssign, 50), p95: pct(toAssign, 95), p99: pct(toAssign, 99) };
  m.latency = { api_p50_ms: pct(apiLat, 50), api_p95_ms: pct(apiLat, 95), api_p99_ms: pct(apiLat, 99), location_p95_ms: pct(locLat, 95) };
  m.elapsed_s = Math.round((Date.now() - t0) / 1000);
  m.throughput_rps = Math.round((m.http_requests / Math.max(1, m.elapsed_s)) * 10) / 10;
  m.waiting_for_capacity = list.filter((o) => o.status === 'READY' && !o.rider).length;
  const adminToken = await cfg.adminToken?.();
  if (adminToken) {
    const inv = await http('GET', '/api/ops/invariants', adminToken);
    if (inv.status === 200) m.invariants = { ok: inv.data.ok, results: inv.data.results.map((r: any) => ({ name: r.name, violations: r.violations })) };
  }
  // 6) Clean up AFTER results are frozen: in-flight orders would otherwise sit forever with a
  // silent rider and pollute ops views (delays, active counts). Same public API, real cancel rules:
  // the restaurant cancels up to READY; only an admin may cancel a picked-up order.
  if (cfg.cleanupAtEnd !== false) {
    m.phase = 'cleaning up';
    onProgress?.(m);
    const frozen = { http_requests: m.http_requests, failed_requests: m.failed_requests, errors: [...m.errors] };
    const open = list.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
    for (let i = 0; i < open.length; i += 20) {
      await Promise.all(open.slice(i, i + 20).map(async (o) => {
        const token = o.status === 'PICKED_UP' ? adminToken : o.restaurant.token;
        if (!token) return;
        const r = await http('POST', `/api/orders/${o.id}/status`, token, { status: 'CANCELLED', reason: 'simulation ended' });
        if (r.status === 200) { o.status = 'CANCELLED'; m.cancelled_at_end++; }
      }));
    }
    await Promise.all(riders.map((r) => http('POST', `/api/riders/${r.a.id}/availability`, r.a.token, { online: false })));
    Object.assign(m, frozen); // cleanup traffic is not part of the run's results
  }
  m.phase = stoppedByUser ? 'stopped' : 'completed';
  onProgress?.(m);
  return { config: { ...cfg, actorsProvider: undefined, adminToken: undefined, webhookSecret: '[redacted]' }, metrics: m, orders: list.map((o) => ({ id: o.id, status: o.status, rider: o.rider ?? null })) };
}
