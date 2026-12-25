import { describe, expect, it } from 'vitest';
import { OrderFeed, type Wire } from '../../src/modules/tracking/order-feed';

const status = (seq: number, s: string): Wire => ({ seq, event: s === 'DELIVERED' ? 'order_delivered' : s === 'CANCELLED' ? 'order_cancelled' : 'order_status', data: { status: s } });
const assigned = (seq: number, rider: string): Wire => ({ seq, event: 'rider_assigned', data: { rider_id: rider } });
const loc = (order_seq: number, fix: number): Wire => ({ order_seq, fix, event: 'rider_location', data: { fix } });
const eta = (order_seq: number, fix: number, m: number | null = 5): Wire => ({ order_seq, fix, event: 'eta_updated', data: { eta_minutes: m } });
const snap = (seq: number, s = 'READY', fix = 0) => ({ seq, fix, status: s, data: { order: { id: 'o', status: s } } });

function feed() {
  const out: string[] = [];
  const f = new OrderFeed((w) => out.push(`${w.event}:${w.id ?? w.fix ?? ''}`));
  return { f, out };
}

describe('what one viewer of an order is sent', () => {
  it('nothing the snapshot already contains is sent after it, and nothing after it is lost', () => {
    const { f, out } = feed();
    f.start(snap(12), [], [status(11, 'ACCEPTED'), status(12, 'READY'), assigned(13, 'r')]);
    expect(out).toEqual(['snapshot:12', 'rider_assigned:13']);
  });

  it('missed events come before the snapshot, once each and in order, even if published twice', () => {
    const { f, out } = feed();
    f.start(snap(14, 'PICKED_UP'), [status(12, 'READY'), assigned(13, 'r'), assigned(13, 'r'), status(14, 'PICKED_UP'), { ...status(15, 'X') }], [status(14, 'PICKED_UP'), status(15, 'X')], 11);
    expect(out).toEqual(['order_status:12', 'rider_assigned:13', 'order_status:14', 'snapshot:14', 'order_status:15']);
  });

  it('a duplicate or late status never moves the order backwards', () => {
    const { f, out } = feed();
    f.start(snap(10), [], []);
    f.push(status(12, 'PICKED_UP')); f.push(status(11, 'READY')); f.push(status(12, 'PICKED_UP'));
    expect(out).toEqual(['snapshot:10', 'order_status:12']);
  });

  it('positions only move forward in time, and never belong to a rider who lost the order', () => {
    const { f, out } = feed();
    f.start(snap(10, 'READY', 100), [], []);
    f.push(loc(10, 90)); f.push(loc(10, 100)); f.push(loc(10, 110)); f.push(loc(10, 105));
    f.push({ seq: 11, event: 'rider_unassigned', data: {} });
    f.push(loc(10, 120));                 // computed before the change
    f.push(assigned(12, 'other'));
    f.push(loc(12, 50));                  // the new rider's own clock starts over
    expect(out).toEqual(['snapshot:10', 'rider_location:110', 'rider_unassigned:11', 'rider_assigned:12', 'rider_location:50']);
  });

  it('an ETA from an earlier stage or an older position is dropped; an offer in between changes nothing', () => {
    const { f, out } = feed();
    f.start(snap(10, 'READY', 100), [], []);
    f.push({ seq: 11, event: 'dispatch_update', data: {} });
    f.push(eta(10, 110));                 // still the same stage
    f.push(eta(10, 105));                 // slower instance
    f.push(status(12, 'PICKED_UP'));
    f.push(eta(11, 120));
    f.push(eta(12, 120)); f.push(eta(12, 120, null));
    expect(out).toEqual(['snapshot:10', 'dispatch_update:11', 'eta_updated:110', 'order_status:12', 'eta_updated:120', 'eta_updated:120']);
  });

  it('after the end nothing else is sent, and a finished order says so even to a new viewer', () => {
    const { f, out } = feed();
    f.start(snap(10, 'PICKED_UP', 5), [], []);
    f.push(status(11, 'DELIVERED')); f.push(loc(11, 50)); f.push(eta(11, 50)); f.push(status(12, 'READY'));
    expect(out).toEqual(['snapshot:10', 'order_delivered:11']);
    expect(f.finished).toBe(true);
    const late = feed();
    late.f.start(snap(11, 'CANCELLED'), [], []);
    expect(late.out).toEqual(['snapshot:11', 'order_cancelled:11']);
    const again = feed();
    again.f.start(snap(11, 'DELIVERED'), [status(11, 'DELIVERED')], [], 10);
    expect(again.out).toEqual(['order_delivered:11', 'snapshot:11']);
  });

  it('can start over with a new snapshot without repeating or losing anything', () => {
    const { f, out } = feed();
    f.start(snap(10), [], []);
    f.push(status(11, 'PICKED_UP'));
    f.start(snap(13, 'PICKED_UP'), [], [status(12, 'X'), status(14, 'Y')]);
    expect(out).toEqual(['snapshot:10', 'order_status:11', 'snapshot:13', 'order_status:14']);
  });
});
