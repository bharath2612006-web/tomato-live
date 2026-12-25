import client from 'prom-client';
import { config } from '../config';
import { haversine, roadDistance, type LatLng } from './geo';
import { logger } from './logger';
import { registry } from './metrics';

/**
 * Shortest road distances and their geometry from a self-hosted OSRM (graph: infrastructure/osrm). Everything that uses it works without it:
 * when the engine is off, slow, down, or the place is outside its map, callers get the documented
 * estimate (straight line x ROAD_FACTOR) and `basis` says which one was used.
 *
 * Only distances are taken from OSRM. Its car durations assume free-flowing roads (~39 km/h in
 * central Bengaluru), so travel time stays distance / AVG_SPEED_KMPH.
 *
 * Never call this inside a database transaction: dispatch must not wait for a network service.
 */
export type Basis = 'road_route' | 'estimated_road_distance';
export type LegCost = (a: LatLng, b: LatLng) => number;
export type Legs = { leg: LegCost; basis: Basis };
export type Path = { coordinates: Array<[number, number]>; distance_m: number; basis: Basis };

const requests = new client.Counter({ name: 'tomato_routing_requests_total', help: 'Routing engine calls', labelNames: ['kind', 'outcome'], registers: [registry] });

class Lru<V> {
  private m = new Map<string, V>();
  constructor(private max: number) {}
  get(k: string) { const v = this.m.get(k); if (v !== undefined) { this.m.delete(k); this.m.set(k, v); } return v; }
  set(k: string, v: V) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!); }
  clear() { this.m.clear(); }
}

// ~11 m: a rider waiting at a light or a kitchen reuses the answer.
const pt = (p: LatLng) => `${p.lng.toFixed(4)},${p.lat.toFixed(4)}`;
const legKey = (a: LatLng, b: LatLng) => `${pt(a)};${pt(b)}`;
const legCache = new Lru<number>(20_000);
const pathCache = new Lru<Path>(500);

/** Opens after repeated failures so a dead router costs nothing; one trial call after the cool-down closes it. */
const breaker = { failures: 0, openUntil: 0, trial: false };
const THRESHOLD = 3;
const COOL_DOWN_MS = 10_000;

export const routingStatus = () => (!config.OSRM_URL ? 'off' : breaker.failures >= THRESHOLD ? 'down' : 'up');
export function resetRouting() { legCache.clear(); pathCache.clear(); Object.assign(breaker, { failures: 0, openUntil: 0, trial: false }); }

class OutsideMap extends Error {}

async function osrm(kind: 'table' | 'route', points: LatLng[], params: string): Promise<any | null> {
  if (!config.OSRM_URL) return null;
  const open = breaker.failures >= THRESHOLD;
  if (open && (Date.now() < breaker.openUntil || breaker.trial)) { requests.inc({ kind, outcome: 'skipped' }); return null; }
  if (open) breaker.trial = true;
  try {
    const coords = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
    const res = await fetch(`${config.OSRM_URL}/${kind}/v1/driving/${coords}?${params}`, { signal: AbortSignal.timeout(config.ROUTING_TIMEOUT_MS) });
    const body: any = await res.json();
    // 4xx is an answer ("no route between these points"), not an outage.
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    breaker.failures = 0;
    if (body.code !== 'Ok') { requests.inc({ kind, outcome: 'no_route' }); return null; }
    // OSRM snaps any point to its nearest road, even one hundreds of km away.
    const snapped = [...(body.waypoints ?? body.sources ?? [])];
    if (snapped.some((w: any) => w.distance > config.ROUTING_MAX_SNAP_M)) throw new OutsideMap();
    requests.inc({ kind, outcome: 'ok' });
    return body;
  } catch (err: any) {
    if (err instanceof OutsideMap) { requests.inc({ kind, outcome: 'outside_map' }); return null; }
    breaker.failures++;
    breaker.openUntil = Date.now() + COOL_DOWN_MS;
    requests.inc({ kind, outcome: 'error' });
    if (breaker.failures === THRESHOLD) logger.warn({ err: err?.message }, 'routing engine unavailable; using estimated distances');
    return null;
  } finally {
    breaker.trial = false;
  }
}

const estimate: Legs = { leg: roadDistance, basis: 'estimated_road_distance' };

/**
 * Leg costs between every pair of points. All-or-nothing: routed and estimated legs are never mixed
 * in one answer, because comparing them would pick wrong stop sequences.
 */
export async function legsBetween(points: LatLng[]): Promise<Legs> {
  const uniq = [...new Map(points.map((p) => [pt(p), p])).values()];
  if (!config.OSRM_URL || uniq.length < 2) return estimate;
  const pairs = uniq.flatMap((a) => uniq.filter((b) => b !== a).map((b) => [a, b] as const));
  if (pairs.some(([a, b]) => legCache.get(legKey(a, b)) === undefined)) {
    const body = await osrm('table', uniq, 'annotations=distance');
    if (!body || body.distances.some((r: any[]) => r.some((d) => d == null))) return estimate;
    uniq.forEach((a, i) => uniq.forEach((b, j) => { if (i !== j) legCache.set(legKey(a, b), body.distances[i][j]); }));
  }
  const local = new Map(pairs.map(([a, b]) => [legKey(a, b), legCache.get(legKey(a, b))!]));
  return {
    basis: 'road_route',
    leg: (a, b) => (pt(a) === pt(b) ? haversine(a, b) : local.get(legKey(a, b)) ?? roadDistance(a, b)),
  };
}

/** The road path through the points in order, or the straight lines between them when estimated. */
export async function pathThrough(points: LatLng[]): Promise<Path> {
  const fallback = (): Path => ({
    coordinates: points.map((p) => [round(p.lng), round(p.lat)]),
    distance_m: Math.round(points.slice(1).reduce((s, p, i) => s + roadDistance(points[i]!, p), 0)),
    basis: 'estimated_road_distance',
  });
  if (points.length < 2) return fallback();
  const key = points.map(pt).join(';');
  const hit = pathCache.get(key);
  if (hit) return hit;
  const body = await osrm('route', points, 'overview=full&geometries=geojson&steps=false');
  if (!body?.routes?.[0]) return fallback();
  const r = body.routes[0];
  const path: Path = { coordinates: r.geometry.coordinates.map(([x, y]: [number, number]) => [round(x), round(y)]), distance_m: Math.round(r.distance), basis: 'road_route' };
  pathCache.set(key, path);
  return path;
}
const round = (v: number) => Math.round(v * 1e5) / 1e5;

/** Douglas-Peucker, for overview maps that draw many routes at once. */
export function simplify(line: Array<[number, number]>, toleranceM: number): Array<[number, number]> {
  if (line.length < 3) return line;
  const kx = 111_320 * Math.cos((line[0]![1] * Math.PI) / 180), ky = 111_320;
  const keep = new Uint8Array(line.length); keep[0] = keep[line.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, line.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const ax = line[i]![0] * kx, ay = line[i]![1] * ky, dx = line[j]![0] * kx - ax, dy = line[j]![1] * ky - ay, len2 = dx * dx + dy * dy;
    let far = -1, max = toleranceM * toleranceM;
    for (let k = i + 1; k < j; k++) {
      const px = line[k]![0] * kx - ax, py = line[k]![1] * ky - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d2 = (px - t * dx) ** 2 + (py - t * dy) ** 2;
      if (d2 > max) { max = d2; far = k; }
    }
    if (far > 0) { keep[far] = 1; stack.push([i, far], [far, j]); }
  }
  return line.filter((_, i) => keep[i]);
}
