import { describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { classifyDelay, type DelayInput } from '../../src/modules/support/delays';
import { validateAnswer } from '../../src/modules/support/grounding';

const now = Date.parse('2026-01-01T12:00:00Z');
const ago = (m: number) => new Date(now - m * 60_000).toISOString();
const base: DelayInput = { status: 'PLACED', payment_status: 'PENDING', created_at: ago(2), prep_minutes: 15, trip_m: 3000, offers_expired: 0, offers_rejected: 0, no_rider_events: 0, now };

describe('delay classification', () => {
  it('payment pending', () => expect(classifyDelay({ ...base, created_at: ago(10) }).category).toBe('PAYMENT_PENDING'));
  it('restaurant acceptance', () => expect(classifyDelay({ ...base, payment_status: 'PAID', paid_at: ago(9) }).category).toBe('RESTAURANT_ACCEPTANCE_DELAY'));
  it('preparation', () => expect(classifyDelay({ ...base, status: 'ACCEPTED', payment_status: 'PAID', accepted_at: ago(30) }).category).toBe('RESTAURANT_PREPARATION_DELAY'));
  it('no riders', () => expect(classifyDelay({ ...base, status: 'READY', payment_status: 'PAID', ready_at: ago(8), no_rider_events: 3 }).category).toBe('NO_RIDERS_AVAILABLE'));
  it('offer timeout', () => expect(classifyDelay({ ...base, status: 'READY', payment_status: 'PAID', ready_at: ago(8), offers_expired: 3 }).category).toBe('OFFER_TIMEOUT'));
  it('rider offline', () => expect(classifyDelay({ ...base, status: 'PICKED_UP', payment_status: 'PAID', assigned_at: ago(10), picked_up_at: ago(5), rider_last_seen: ago(3) }).category).toBe('RIDER_OFFLINE'));
  it('pickup delay', () => expect(classifyDelay({ ...base, status: 'READY', payment_status: 'PAID', ready_at: ago(25), assigned_at: ago(20), rider_last_seen: ago(0.1) }).category).toBe('PICKUP_DELAY'));
  it('delivery delay', () => expect(classifyDelay({ ...base, status: 'PICKED_UP', payment_status: 'PAID', picked_up_at: ago(40), rider_last_seen: ago(0.1) }).category).toBe('DELIVERY_DELAY'));
  it('on time with evidence', () => {
    const r = classifyDelay({ ...base, status: 'PICKED_UP', payment_status: 'PAID', picked_up_at: ago(3), rider_last_seen: ago(0.05) });
    expect(r.category).toBe('ON_TIME');
    expect(r.evidence.length).toBeGreaterThan(0);
    expect(r.timestamps.picked_up_at).toBe(ago(3));
  });
  it('never cites causes it has no data for', () => {
    for (const c of [classifyDelay({ ...base, created_at: ago(10) }), classifyDelay({ ...base, status: 'READY', payment_status: 'PAID', ready_at: ago(8), no_rider_events: 2 })]) {
      expect(JSON.stringify(c)).not.toMatch(/traffic|weather|breakdown/i);
    }
  });
});

describe('delay classification: orders that are over, or that nothing is known about', () => {
  const at = (m: number) => new Date(Date.parse(ago(120)) + m * 60_000).toISOString();
  /** Minutes after the order was placed; 15 min of cooking and 3 km are planned for. */
  const delivered = (t: { paid?: number; accepted?: number; ready?: number; assigned?: number; picked?: number; done: number }, more: Partial<DelayInput> = {}) => classifyDelay({
    ...base, status: 'DELIVERED', payment_status: 'PAID', created_at: at(0), paid_at: at(t.paid ?? 1), accepted_at: at(t.accepted ?? 2), ready_at: at(t.ready ?? 15),
    assigned_at: at(t.assigned ?? 16), picked_up_at: at(t.picked ?? 20), delivered_at: at(t.done), ...more,
  });
  it('delivered in time', () => expect(delivered({ done: 32 })).toMatchObject({ category: 'ON_TIME', late: false }));
  it('delivered late: names the stage that ran over, with its times', () => {
    expect(delivered({ done: 90 })).toMatchObject({ category: 'DELIVERY_DELAY', late: true });
    const kitchen = delivered({ ready: 70, assigned: 71, picked: 74, done: 86 });
    expect(kitchen).toMatchObject({ category: 'RESTAURANT_PREPARATION_DELAY', late: true });
    expect(kitchen.evidence.join(' ')).toMatch(/1 h 8 min.*20\.0 min/);
    expect(delivered({ paid: 50, accepted: 51, ready: 64, assigned: 65, picked: 69, done: 81 }).category).toBe('PAYMENT_PENDING');
    expect(delivered({ accepted: 60, ready: 73, assigned: 74, picked: 78, done: 90 }).category).toBe('RESTAURANT_ACCEPTANCE_DELAY');
    expect(delivered({ picked: 80, done: 92 }).category).toBe('PICKUP_DELAY');
    expect(delivered({ assigned: 70, picked: 74, done: 86 }, { no_rider_events: 5 }).category).toBe('NO_RIDERS_AVAILABLE');
    expect(delivered({ assigned: 70, picked: 74, done: 86 }, { offers_expired: 4 }).category).toBe('OFFER_TIMEOUT');
  });
  it('delivered late without a record of why: says so', () => {
    expect(delivered({ assigned: 70, picked: 74, done: 86 })).toMatchObject({ category: 'INSUFFICIENT_DATA', late: true });
    expect(delivered({ done: 90 }, { accepted_at: null, ready_at: null, assigned_at: null, picked_up_at: null })).toMatchObject({ category: 'INSUFFICIENT_DATA', late: true });
  });
  it('cancelled orders are not called late', () => expect(classifyDelay({ ...base, status: 'CANCELLED' })).toMatchObject({ category: 'INSUFFICIENT_DATA', late: false }));
  it('waiting a short while is not a delay, at any stage', () => {
    const paid = { ...base, payment_status: 'PAID' };
    for (const i of [base, { ...paid, paid_at: ago(1) }, { ...paid, status: 'ACCEPTED', accepted_at: ago(10) }, { ...paid, status: 'READY', ready_at: ago(2), no_rider_events: 1 }, { ...paid, status: 'READY', ready_at: ago(6), assigned_at: ago(5), rider_last_seen: ago(0) }])
      expect(classifyDelay(i)).toMatchObject({ category: 'ON_TIME', late: false });
  });
  it('ready for long, but dispatch has recorded nothing: insufficient evidence, not a guess', () =>
    expect(classifyDelay({ ...base, status: 'READY', payment_status: 'PAID', ready_at: ago(8) })).toMatchObject({ category: 'INSUFFICIENT_DATA', late: true }));
  it('repeated expirations outweigh a few empty searches; one expiration is not a pattern', () => {
    const waiting = { ...base, status: 'READY', payment_status: 'PAID', ready_at: ago(8) };
    expect(classifyDelay({ ...waiting, offers_expired: 3, no_rider_events: 2 }).category).toBe('OFFER_TIMEOUT');
    expect(classifyDelay({ ...waiting, offers_expired: 1, no_rider_events: 2 }).category).toBe('NO_RIDERS_AVAILABLE');
  });
  it('uses the configured offline limit', () => {
    const before = config.RIDER_OFFLINE_AFTER_SECONDS;
    config.RIDER_OFFLINE_AFTER_SECONDS = 300;
    try { expect(classifyDelay({ ...base, status: 'PICKED_UP', payment_status: 'PAID', picked_up_at: ago(4), rider_last_seen: ago(3) }).category).toBe('ON_TIME'); }
    finally { config.RIDER_OFFLINE_AFTER_SECONDS = before; }
  });
});

describe('support answer grounding validation', () => {
  it('rejects a claimed delivery when the order is not delivered', () => {
    expect(validateAnswer('Good news, your order has been delivered!', { status: 'READY' }).passed).toBe(false);
  });
  it('rejects an invented ETA', () => {
    expect(validateAnswer('It will arrive in 5 minutes.', { status: 'ACCEPTED', eta_minutes: 25 }).passed).toBe(false);
    expect(validateAnswer('It will arrive in 5 minutes.', { status: 'PLACED', eta_minutes: null }).passed).toBe(false);
  });
  it('rejects a claimed payment that did not happen', () => {
    expect(validateAnswer('Your payment was successful.', { status: 'PLACED', payment_status: 'PENDING' }).passed).toBe(false);
  });
  it('accepts grounded answers', () => {
    expect(validateAnswer('Your order is being prepared; about 24 min to go.', { status: 'ACCEPTED', eta_minutes: 25 }).passed).toBe(true);
  });
});
