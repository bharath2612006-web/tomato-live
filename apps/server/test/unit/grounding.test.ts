import { describe, expect, it } from 'vitest';
import { validateAnswer, type VerifiedFacts } from '../../src/modules/support/grounding';

const ok = (answer: string, facts: VerifiedFacts) => expect(validateAnswer(answer, facts), answer).toEqual({ passed: true, issues: [] });
const blocked = (answer: string, facts: VerifiedFacts, why: RegExp) => {
  const v = validateAnswer(answer, facts);
  expect(v.passed, answer).toBe(false);
  expect(v.issues.join('; ')).toMatch(why);
};

describe('support answers must match verified status', () => {
  it.each([
    ['Your order has been accepted and the kitchen is preparing it.', 'PLACED'],
    ['The restaurant has accepted your order.', 'PLACED'],
    ['Your food is being prepared.', 'READY'],
    ['Your order is ready for pickup.', 'ACCEPTED'],
    ['Your order is on its way to you.', 'READY'],
    ['Your order has been delivered.', 'PICKED_UP'],
    ['Your order was cancelled.', 'ACCEPTED'],
    ['Your order is still waiting for the restaurant to accept it.', 'READY'],
  ])('blocks "%s" when the order is %s', (answer, status) => blocked(answer, { status }, /verified status/));

  it.each([
    ['Your order has been accepted and the kitchen is preparing it.', 'ACCEPTED'],
    ['The restaurant accepted your order and it is ready at the restaurant.', 'READY'],
    ['Your order has not been accepted yet.', 'PLACED'],
    ["The restaurant hasn't accepted your order yet.", 'PLACED'],
    ['Once it has been accepted, the kitchen will start preparing it.', 'PLACED'],
    ['Your order is waiting for the restaurant to accept it.', 'PLACED'],
    ['It has been picked up and is on its way to you.', 'PICKED_UP'],
    ['Your order has been delivered.', 'DELIVERED'],
  ])('allows "%s" when the order is %s', (answer, status) => ok(answer, { status }));

  it('blocks any status claim when no tool returned a status', () => blocked('Your order has been delivered.', {}, /no verified status/));
  it('checks status claims against the order list when that is all the model looked up', () => {
    ok('Your last order has been delivered.', { listed_statuses: ['DELIVERED'] });
    blocked('Your last order has been delivered.', { listed_statuses: ['PLACED'] }, /verified status/);
  });
});

describe('support answers must not deny what is verified, or say it in other words', () => {
  it.each([
    ['Your order has not been accepted yet.', { status: 'ACCEPTED' }],
    ["Your food isn't ready yet.", { status: 'READY' }],
    ["Your order hasn't been picked up yet.", { status: 'PICKED_UP' }],
    ['Your order is yet to be delivered.', { status: 'DELIVERED' }],
    ['Your order has not been cancelled.', { status: 'CANCELLED' }],
    ['Your payment has not been received.', { status: 'ACCEPTED', payment_status: 'PAID' }],
    ['No rider has been assigned yet.', { status: 'READY', rider_assigned: true }],
    ['The rider has collected your order.', { status: 'READY', rider_assigned: true }],
    ['Your order is with the rider.', { status: 'READY', rider_assigned: true }],
    ['Your food left the restaurant.', { status: 'READY' }],
    ['It will be there by 8 pm.', { status: 'PICKED_UP', eta_minutes: 12 }],
    ['Your order should be there in half an hour.', { status: 'PICKED_UP', eta_minutes: 30 }],
  ] as Array<[string, VerifiedFacts]>)('blocks "%s" for %o', (answer, facts) => expect(validateAnswer(answer, facts).passed).toBe(false));

  it.each([
    ["Your order hasn't been picked up yet because no rider is available right now.", { status: 'READY', rider_assigned: false }],
    ['It is not ready yet.', { status: 'ACCEPTED' }],
    ['The rider has not accepted the offer yet.', { status: 'READY', rider_assigned: false }],
    ['If it has not been accepted within a few minutes, please contact us.', { status: 'ACCEPTED' }],
    ['Your order can not be cancelled any more, but it has not been delivered yet.', { status: 'PICKED_UP' }],
    ['Your payment has not been confirmed.', { status: 'PLACED', payment_status: 'PENDING' }],
    ['Once your payment is confirmed, the restaurant will accept your order.', { status: 'PLACED', payment_status: 'PENDING' }],
    ['It has been picked up by Ravi, who is 2.4 km away and should arrive in about 12 minutes.', { status: 'PICKED_UP', rider_assigned: true, rider_name: 'Ravi Kumar', distances_m: [2400], eta_minutes: 12 }],
  ] as Array<[string, VerifiedFacts]>)('allows "%s" for %o', (answer, facts) => ok(answer, facts));
});

describe('support answers must not invent causes, riders, distances or times', () => {
  it.each(['It is late because of heavy traffic.', 'Rain is slowing deliveries down.', "The rider's bike had a breakdown.", 'The kitchen is short-staffed today.'])(
    'blocks the unverified cause in "%s"', (a) => blocked(a, { status: 'PICKED_UP', rider_assigned: true }, /cause/));
  it('allows saying that a cause is unknown', () => ok('I have no information about traffic.', { status: 'PICKED_UP' }));

  it('blocks a rider nobody verified, and a wrong name', () => {
    blocked('A rider has been assigned and is heading to the restaurant.', { status: 'READY', rider_assigned: false }, /rider/);
    blocked('Your rider is on the way.', { status: 'READY' }, /rider/);
    blocked('Your rider Sam has been assigned.', { status: 'READY', rider_assigned: true, rider_name: 'Ravi Kumar' }, /name/);
    ok('Your rider Ravi has been assigned.', { status: 'READY', rider_assigned: true, rider_name: 'Ravi Kumar' });
    ok('No rider has been assigned yet.', { status: 'READY', rider_assigned: false });
    ok('We are looking for the nearest available rider.', { status: 'READY', rider_assigned: false });
  });

  it('blocks a distance no tool returned', () => {
    blocked('Your rider is 200 m away.', { status: 'READY', rider_assigned: true, distances_m: [1840] }, /distance/);
    ok('Your rider is about 1.8 km away.', { status: 'READY', rider_assigned: true, distances_m: [1840] });
  });

  it('tells elapsed time from arrival time', () => {
    ok('Your order was ready 8 minutes ago and we are still looking for a rider.', { status: 'READY', elapsed_min: [8.2] });
    blocked('Your order was ready 25 minutes ago.', { status: 'READY', elapsed_min: [8.2] }, /25 min/);
    // An elapsed time can never vouch for an arrival time.
    blocked('It will arrive in 8 minutes.', { status: 'READY', elapsed_min: [8.2], eta_minutes: null }, /no verified ETA/);
    ok('It will arrive in 20-25 minutes.', { status: 'READY', eta_minutes: 22 });
    blocked('It will arrive in 5 to 60 minutes.', { status: 'READY', eta_minutes: 22 }, /min/);
    blocked('It will arrive at 7:45 PM.', { status: 'READY', eta_minutes: 22 }, /clock time/);
  });

  it('checks payment and refund claims', () => {
    blocked('We received your payment.', { status: 'PLACED', payment_status: 'PENDING' }, /payment/);
    blocked('Your payment was successful.', { status: 'PLACED' }, /payment/);
    blocked('Your money has been refunded.', { status: 'CANCELLED', payment_status: 'PAID' }, /refund/);
    ok('Your payment was successful.', { status: 'PLACED', payment_status: 'PAID' });
    ok('We have not received your payment yet.', { status: 'PLACED', payment_status: 'PENDING' });
  });
});
