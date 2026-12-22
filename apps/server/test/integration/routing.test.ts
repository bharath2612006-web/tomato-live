import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { haversine, roadDistance } from '../../src/lib/geo';
import { legsBetween, pathThrough, resetRouting, routingStatus, simplify } from '../../src/lib/routing';
import { recomputeRoute } from '../../src/worker/routes';
import { actors, api, dispatch, readyOrder, uniqueCenter } from '../helpers';

/** Stand-in for OSRM: every road is 3x the straight line and bends through a marker point. */
const stub = { calls: 0, mode: 'ok' as 'ok' | 'error' | 'hang' | 'far' | 'noroute' };
let server: Server;
beforeAll(async () => {
  server = createServer((req, res) => {
    stub.calls++;
    if (stub.mode === 'hang') return;
    if (stub.mode === 'error') { res.statusCode = 502; res.end('{}'); return; }
    if (stub.mode === 'noroute') { res.statusCode = 400; res.end(JSON.stringify({ code: 'NoRoute' })); return; }
    const [, kind, , , coords] = new URL(req.url!, 'http://x').pathname.split('/');
    const pts = coords!.split(';').map((c) => { const [lng, lat] = c.split(',').map(Number); return { lat: lat!, lng: lng! }; });
    const wp = pts.map((p) => ({ location: [p.lng, p.lat], distance: stub.mode === 'far' ? 815_774 : 12 }));
    if (kind === 'table') res.end(JSON.stringify({ code: 'Ok', sources: wp, destinations: wp, distances: pts.map((a) => pts.map((b) => haversine(a, b) * 3)) }));
    else {
      const line = pts.flatMap((p, i) => (i ? [[p.lng, pts[i - 1]!.lat], [p.lng, p.lat]] : [[p.lng, p.lat]]));
      res.end(JSON.stringify({ code: 'Ok', waypoints: wp, routes: [{ distance: pts.slice(1).reduce((s, p, i) => s + haversine(pts[i]!, p) * 3, 0), geometry: { coordinates: line } }] }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  config.OSRM_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { config.OSRM_URL = ''; server.closeAllConnections(); server.close(); });
beforeEach(() => { resetRouting(); stub.calls = 0; stub.mode = 'ok'; });

const A = { lat: 12.97, lng: 77.59 }, B = { lat: 12.98, lng: 77.6 }, C = { lat: 12.96, lng: 77.61 };

describe('routing client', () => {
  it('returns road distances and geometry, and answers repeats from cache', async () => {
    const l = await legsBetween([A, B, C]);
    expect(l.basis).toBe('road_route');
    expect(l.leg(A, B)).toBeCloseTo(haversine(A, B) * 3, 0);
    await legsBetween([B, C]);
    expect(stub.calls).toBe(1);
    const p = await pathThrough([A, B]);
    expect(p.basis).toBe('road_route');
    expect(p.coordinates).toHaveLength(3);
  });

  it('falls back when the router snapped to a road far away (place outside the map)', async () => {
    stub.mode = 'far';
    const l = await legsBetween([A, B]);
    expect(l.basis).toBe('estimated_road_distance');
    expect(l.leg(A, B)).toBe(roadDistance(A, B));
    expect((await pathThrough([A, B])).coordinates).toEqual([[A.lng, A.lat], [B.lng, B.lat]]);
    expect(routingStatus()).toBe('up'); // an answer, not an outage
  });

  it('opens the circuit after 3 failures, then stops calling the router', async () => {
    stub.mode = 'error';
    for (let i = 0; i < 6; i++) expect((await legsBetween([A, B])).basis).toBe('estimated_road_distance');
    expect(stub.calls).toBe(3);
    expect(routingStatus()).toBe('down');
  });

  it('gives up on a hanging router within the timeout', async () => {
    stub.mode = 'hang';
    const t = performance.now();
    expect((await legsBetween([A, B])).basis).toBe('estimated_road_distance');
    expect(performance.now() - t).toBeLessThan(config.ROUTING_TIMEOUT_MS + 300);
  });

  it('treats "no route" as an answer and does not open the circuit', async () => {
    stub.mode = 'noroute';
    for (let i = 0; i < 5; i++) await legsBetween([A, B]);
    expect(routingStatus()).toBe('up');
  });

  it('simplify keeps ends and corners, drops points on a straight', () => {
    const line: Array<[number, number]> = [[77.59, 12.97], [77.595, 12.97], [77.6, 12.97], [77.6, 12.98]];
    expect(simplify(line, 8)).toEqual([line[0], line[2], line[3]]);
  });
});

describe('road routes in the product', () => {
  async function assigned(near = uniqueCenter(), customers = 1) {
    const a = await actors({ riders: 1, customers, near, radius_m: 600 });
    const orders = [];
    for (let i = 0; i < customers; i++) {
      const o = await readyOrder(a.customers[i]!, a.restaurants[0]!);
      const d = await dispatch(o.id);
      if (d.result !== 'offered') throw new Error(`no offer: ${JSON.stringify(d)}`);
      await api('POST', `/api/riders/${a.riders[0]!.id}/offers/${d.offer_id}/accept`, { token: a.riders[0]!.token });
      orders.push(o);
    }
    return { a, orders, rider: a.riders[0]! };
  }

  it('tracking returns a routed ETA and path; without the router the same order is labelled estimated', async () => {
    const { a, orders: [o] } = await assigned();
    const get = async () => (await api('GET', `/api/orders/${o.id}/tracking`, { token: a.customers[0]!.token })).body;
    const routed = await get();
    expect(routed.eta).toMatchObject({ basis: 'road_route', stage: 'TO_RESTAURANT' });
    expect(routed.eta.note).toContain('by road');
    expect(routed.route.basis).toBe('road_route');
    expect(routed.route.coordinates.length).toBeGreaterThan(3);
    resetRouting(); stub.mode = 'error';
    const est = await get();
    expect(est.eta.basis).toBe('estimated_road_distance');
    expect(est.route).toMatchObject({ basis: 'estimated_road_distance' });
    expect(est.eta.remaining_m).toBeLessThan(routed.eta.remaining_m); // 1.5x vs the stub's 3x
  });

  it("a batched trip never shows one customer the other customer's address", async () => {
    const { a, orders, rider } = await assigned(uniqueCenter(), 2);
    const [x, y] = orders as any[];
    const near = (c: [number, number], p: { lat: number; lng: number }) => Math.abs(c[0] - p.lng) < 2e-5 && Math.abs(c[1] - p.lat) < 2e-5;
    const res = (await api('GET', `/api/orders/${x.id}/tracking`, { token: a.customers[0]!.token })).body;
    expect(res.eta.batched).toBe(true);
    expect(res.route.coordinates.some((c: [number, number]) => near(c, x.dropoff))).toBe(true);
    expect(res.route.coordinates.some((c: [number, number]) => near(c, y.dropoff))).toBe(false);
    // The rider's own plan does contain both, with stored geometry.
    await recomputeRoute(rider.id);
    const plan = (await api('GET', `/api/riders/${rider.id}`, { token: rider.token })).body.route;
    expect(plan).toMatchObject({ basis: 'road_route', batched: true });
    for (const o of [x, y]) expect(plan.geometry.some((c: [number, number]) => near(c, o.dropoff))).toBe(true);
  });

  it('navigation gives the rider the next stop and path, and is private to that rider', async () => {
    const { orders: [o], rider } = await assigned();
    const nav = (await api('GET', `/api/riders/${rider.id}/navigation`, { token: rider.token })).body;
    expect(nav.next_stop).toMatchObject({ order_id: o.id, kind: 'PICKUP' });
    expect(nav.path.basis).toBe('road_route');
    const other = (await actors({ riders: 1 })).riders[0]!;
    expect((await api('GET', `/api/riders/${rider.id}/navigation`, { token: other.token })).status).toBe(403);
  });

  it('dispatch never waits for the router', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    stub.mode = 'hang'; stub.calls = 0;
    expect((await dispatch(o.id)).result).toBe('offered');
    expect(stub.calls).toBe(0);
  });
});
