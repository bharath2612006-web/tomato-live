import { describe, expect, it } from 'vitest';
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
