import { describe, expect, it } from 'vitest';
import { checkTransition, type OrderFacts } from '../../src/modules/orders/state-machine';

const base: OrderFacts = { status: 'PLACED', payment_status: 'PAID', customer_id: 'c1', restaurant_id: 'r1', rider_id: null };
const rest = { id: 'r1', role: 'RESTAURANT' as const };
const cust = { id: 'c1', role: 'CUSTOMER' as const };
const rider = { id: 'd1', role: 'RIDER' as const };
const admin = { id: 'a1', role: 'ADMIN' as const };

describe('order state machine', () => {
  it('allows the happy path one step at a time', () => {
    expect(checkTransition(base, 'ACCEPTED', rest)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'ACCEPTED' }, 'READY', rest)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'READY', rider_id: 'd1' }, 'PICKED_UP', rider)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'PICKED_UP', rider_id: 'd1' }, 'DELIVERED', rider)).toEqual({ ok: true });
  });

  it('rejects skipped and backward transitions', () => {
    expect(checkTransition(base, 'READY', rest)).toMatchObject({ ok: false, code: 'INVALID_ORDER_TRANSITION' });
    expect(checkTransition({ ...base, status: 'READY' }, 'ACCEPTED', rest)).toMatchObject({ ok: false, code: 'INVALID_ORDER_TRANSITION' });
    expect(checkTransition({ ...base, status: 'READY', rider_id: 'd1' }, 'DELIVERED', rider)).toMatchObject({ ok: false, code: 'INVALID_ORDER_TRANSITION' });
    expect(checkTransition({ ...base, status: 'ACCEPTED' }, 'PLACED', rest)).toMatchObject({ ok: false });
  });

  it('requires payment before acceptance', () => {
    expect(checkTransition({ ...base, payment_status: 'PENDING' }, 'ACCEPTED', rest)).toMatchObject({ ok: false, code: 'PAYMENT_REQUIRED' });
    expect(checkTransition({ ...base, payment_status: 'FAILED' }, 'ACCEPTED', rest)).toMatchObject({ ok: false, code: 'PAYMENT_REQUIRED' });
  });

  it('enforces roles and ownership', () => {
    expect(checkTransition(base, 'ACCEPTED', cust)).toMatchObject({ ok: false, http: 403 });
    expect(checkTransition(base, 'ACCEPTED', { id: 'other', role: 'RESTAURANT' })).toMatchObject({ ok: false, http: 403 });
    expect(checkTransition({ ...base, status: 'READY' }, 'PICKED_UP', rider)).toMatchObject({ ok: false, code: 'RIDER_NOT_ASSIGNED' });
    expect(checkTransition({ ...base, status: 'READY', rider_id: 'd2' }, 'PICKED_UP', rider)).toMatchObject({ ok: false, code: 'NOT_ASSIGNED_RIDER' });
    expect(checkTransition({ ...base, status: 'READY', rider_id: 'd1' }, 'PICKED_UP', admin)).toMatchObject({ ok: false, http: 403 });
    expect(checkTransition(base, 'ACCEPTED', admin)).toEqual({ ok: true });
  });

  it('applies cancellation rules per role', () => {
    expect(checkTransition(base, 'CANCELLED', cust)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'ACCEPTED' }, 'CANCELLED', cust)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'READY' }, 'CANCELLED', cust)).toMatchObject({ ok: false, code: 'CANCELLATION_NOT_ALLOWED' });
    expect(checkTransition({ ...base, status: 'READY' }, 'CANCELLED', rest)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'PICKED_UP', rider_id: 'd1' }, 'CANCELLED', rest)).toMatchObject({ ok: false, code: 'CANCELLATION_NOT_ALLOWED' });
    expect(checkTransition({ ...base, status: 'PICKED_UP', rider_id: 'd1' }, 'CANCELLED', admin)).toEqual({ ok: true });
    expect(checkTransition({ ...base, status: 'READY', rider_id: 'd1' }, 'CANCELLED', rider)).toMatchObject({ ok: false });
  });

  it('freezes terminal orders and treats repeats as no-ops', () => {
    expect(checkTransition({ ...base, status: 'DELIVERED', rider_id: 'd1' }, 'CANCELLED', admin)).toMatchObject({ ok: false, code: 'ORDER_TERMINAL' });
    expect(checkTransition({ ...base, status: 'CANCELLED' }, 'ACCEPTED', rest)).toMatchObject({ ok: false, code: 'ORDER_TERMINAL' });
    expect(checkTransition({ ...base, status: 'ACCEPTED' }, 'ACCEPTED', rest)).toEqual({ ok: true, noop: true });
  });
});
