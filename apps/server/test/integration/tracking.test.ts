import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { api, actors, dispatch, expectStatus, getApp, openStream, pay, placeOrder, readyOrder, uniqueCenter } from '../helpers';
import { drainOutbox } from '../../src/worker/relay';
import { signToken } from '../../src/modules/auth/auth';

let base = '';
beforeAll(async () => {
  const app = await getApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => { await (await getApp()).close(); });

const subscribe = (path: string, token: string, headers?: Record<string, string>) => openStream(base, path, token, headers);

describe('live tracking over SSE', () => {
  it('requires auth and ownership before streaming', async () => {
    const a = await actors({ customers: 2, near: uniqueCenter() });
    const o = await readyOrder(a.customers[0]!, a.restaurants[0]!);
    expect((await fetch(`${base}/api/orders/${o.id}/track`)).status).toBe(401);
    expect((await fetch(`${base}/api/orders/${o.id}/track`, { headers: { authorization: `Bearer ${a.customers[1]!.token}` } })).status).toBe(404);
  });

  it('pushes a fresh ETA on every stage change, without waiting for a rider ping', async () => {
    const a = await actors({ riders: 0, near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants;
    const o = await placeOrder(c!.token, r!.id);
    await pay(o.id, o.total);
    await drainOutbox();
    const s = subscribe(`/api/orders/${o.id}/track`, c!.token);
    const snap = await s.waitFor((e) => e.event === 'snapshot');
    const before = snap.data.eta.stage;
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: r!.token, body: { status: 'ACCEPTED' } }), 200);
    await drainOutbox();
    const prep = await s.waitFor((e) => e.event === 'eta_updated' && e.data.stage === 'PREPARING');
    expect(prep.data.stage).not.toBe(before);
    expect(prep.data.eta_minutes).toBeGreaterThan(0);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: r!.token, body: { status: 'READY' } }), 200);
    await drainOutbox();
    await s.waitFor((e) => e.event === 'eta_updated' && e.data.stage === 'FINDING_RIDER');
    await s.close();
  });

  it('streams snapshot, assignment, live rider location with ETA, and delivery; then closes', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants, [rd] = a.riders;
    const o = await readyOrder(c!, r!);
    await drainOutbox();
    const s = subscribe(`/api/orders/${o.id}/track`, c!.token);
    const snap = await s.waitFor((e) => e.event === 'snapshot');
    expect(snap.data.order).toMatchObject({ id: o.id, status: 'READY' });
    expect(snap.data.eta).toMatchObject({ stage: 'FINDING_RIDER' });
    expect(snap.data.rider_location).toBeNull();

    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    expectStatus(await api('POST', `/api/riders/${rd!.id}/offers/${d.offer_id}/accept`, { token: rd!.token }), 200);
    await drainOutbox();
    const assigned = await s.waitFor((e) => e.event === 'rider_assigned');
    expect(assigned.data.rider).toMatchObject({ id: rd!.id });
    expect(assigned.id).toBeTruthy();

    expectStatus(await api('POST', `/api/riders/${rd!.id}/location`, { token: rd!.token, body: { lat: o.pickup.lat + 0.01, lng: o.pickup.lng } }), 202);
    const loc = await s.waitFor((e) => e.event === 'rider_location');
    expect(loc.data).toMatchObject({ rider_id: rd!.id, order_id: o.id });
    const eta1 = await s.waitFor((e) => e.event === 'eta_updated' && e.data.stage === 'TO_RESTAURANT');
    // An ETA computed for the previous stage must never follow the assignment.
    const afterAssigned = s.events.slice(s.events.findIndex((e) => e.event === 'rider_assigned'));
    expect(afterAssigned.filter((e) => e.event === 'eta_updated' && e.data.stage === 'FINDING_RIDER')).toEqual([]);
    expect(eta1.data).toMatchObject({ order_id: o.id, stage: 'TO_RESTAURANT', confidence: 'high' });
    expect(eta1.data.eta_minutes).toBeGreaterThan(0);

    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: rd!.token, body: { status: 'PICKED_UP' } }), 200);
    await drainOutbox();
    await s.waitFor((e) => e.event === 'order_status' && e.data.status === 'PICKED_UP');
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: rd!.token, body: { status: 'DELIVERED' } }), 200);
    await drainOutbox();
    await s.waitFor((e) => e.event === 'order_delivered');
    // After delivery, rider movement is no longer exposed.
    const n = s.events.length;
    await api('POST', `/api/riders/${rd!.id}/location`, { token: rd!.token, body: { lat: o.pickup.lat, lng: o.pickup.lng } });
    await new Promise((res) => setTimeout(res, 300));
    expect(s.events.slice(n).filter((e) => e.event === 'rider_location')).toHaveLength(0);
    await s.close();
  });

  it('replays missed status events after reconnect with Last-Event-ID', async () => {
    const a = await actors({ riders: 1, near: uniqueCenter() });
    const [c] = a.customers, [r] = a.restaurants, [rd] = a.riders;
    const o = await readyOrder(c!, r!);
    await drainOutbox();
    const s1 = subscribe(`/api/orders/${o.id}/track`, c!.token);
    await s1.waitFor((e) => e.event === 'snapshot');
    const d = await dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    await drainOutbox();
    const first = await s1.waitFor((e) => e.event === 'dispatch_update' && !!e.id);
    await s1.close();
    // While disconnected: assignment + pickup happen.
    expectStatus(await api('POST', `/api/riders/${rd!.id}/offers/${d.offer_id}/accept`, { token: rd!.token }), 200);
    expectStatus(await api('POST', `/api/orders/${o.id}/status`, { token: rd!.token, body: { status: 'PICKED_UP' } }), 200);
    await drainOutbox();
    const s2 = subscribe(`/api/orders/${o.id}/track`, c!.token, { 'last-event-id': first.id! });
    await s2.waitFor((e) => e.event === 'snapshot');
    await s2.waitFor((e) => e.event === 'rider_assigned');
    await s2.waitFor((e) => e.event === 'order_status' && e.data.status === 'PICKED_UP');
    await s2.close();
  });

  it('ends the stream when its access token expires', async () => {
    const a = await actors({ near: uniqueCenter() });
    const o = await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    const short = await signToken({ id: a.customers[0]!.id, role: 'CUSTOMER' }, 2);
    const s = subscribe(`/api/orders/${o.id}/track`, short);
    await s.waitFor((e) => e.event === 'snapshot');
    await s.waitFor((e) => e.event === 'token_expired');
    expect((await fetch(`${base}/api/orders/${o.id}/track`, { headers: { authorization: `Bearer ${short}` } })).status).toBe(401);
    await s.close();
  });
});
