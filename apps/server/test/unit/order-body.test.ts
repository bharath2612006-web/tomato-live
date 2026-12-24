import { describe, expect, it } from 'vitest';
import { CreateOrderBody, requestHash } from '../../src/modules/orders/service';
import { LocationBody } from '../../src/modules/riders/service';
import { AskBody } from '../../src/modules/support/routes';

const restaurant_id = '11111111-1111-4111-8111-111111111111';
const here = { lat: 12.97, lng: 77.59 };
const issues = (b: unknown) => CreateOrderBody.safeParse(b).error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') ?? '';

describe('order body: accepted spellings', () => {
  it('accepts camelCase and means the same order', () => {
    const a = CreateOrderBody.parse({ restaurantId: restaurant_id, deliveryLocation: here, items: [{ menuItemId: restaurant_id, qty: 2 }] });
    const b = CreateOrderBody.parse({ restaurant_id, delivery_location: here, items: [{ menu_item_id: restaurant_id, quantity: 2 }] });
    expect(a).toEqual(b);
    expect(requestHash(a)).toBe(requestHash(b));
  });

  it.each(['delivery_location', 'dropoff', 'dropoff_location', 'drop', 'drop_location', 'delivery', 'destination', 'location', 'customer_location', 'delivery_address', 'address'])(
    'reads the delivery place from %s', (k) => expect(CreateOrderBody.parse({ restaurant_id, [k]: here }).delivery_location).toEqual(here));

  it('reads flat coordinates, and keeps a text address', () => {
    expect(CreateOrderBody.parse({ restaurant_id, delivery_lat: 12.97, delivery_lng: 77.59 }).delivery_location).toEqual(here);
    expect(CreateOrderBody.parse({ restaurant_id, address: '12 MG Road' })).toMatchObject({ delivery_address: '12 MG Road' });
    expect(CreateOrderBody.parse({ restaurant_id, drop: { ...here, address: '12 MG Road' } })).toMatchObject({ delivery_location: here, delivery_address: '12 MG Road' });
  });

  it('refuses a place under a name it does not know instead of delivering somewhere else', () => {
    expect(issues({ restaurant_id, send_to: here })).toMatch(/send_to.*delivery_location/);
    expect(issues({ restaurant_id, pickup: here })).toBe(''); // the pickup is always the restaurant
  });

  it('still refuses an incomplete or invalid place', () => {
    expect(issues({ restaurant_id, drop: { lat: 12.97 } })).toMatch(/delivery_location/);
    expect(issues({ restaurant_id, drop: { lat: 123, lng: 77 } })).toMatch(/delivery_location/);
    expect(issues({ restaurant_id, delivery_lat: 12.97 })).toMatch(/delivery_location/);
  });
});

describe('order body: items and prices', () => {
  const item = (i: object, extra: object = {}) => CreateOrderBody.parse({ restaurant_id, items: [i], ...extra }).items![0];
  it('accepts an item by name alone, and an item id that is not ours as its name', () => {
    expect(item({ name: 'Pizza', qty: 1 })).toEqual({ name: 'Pizza', quantity: 1 });
    expect(item({ item_id: 'pizza', price: 100 })).toEqual({ name: 'pizza', price: 100, quantity: 1 });
  });
  it('reads a decimal price as rupees, and then every price in that order', () => {
    const b = CreateOrderBody.parse({ restaurant_id, items: [{ name: 'A', price: 249.5 }, { name: 'B', price: 100 }] });
    expect(b.items!.map((i) => i.price)).toEqual([24950, 10000]);
    expect(CreateOrderBody.parse({ restaurant_id, total: 19.99 }).total).toBe(1999);
    expect(item({ name: 'A', price: 250 })!.price).toBe(250); // whole numbers stay paise
  });
  it('treats an empty list with a total as a quick order, but refuses an empty order', () => {
    expect(CreateOrderBody.parse({ restaurant_id, items: [], total: 500 })).toEqual({ restaurant_id, total: 500 });
    expect(issues({ restaurant_id, items: [] })).toMatch(/items/);
  });
  it.each([{ quantity: 1 }, { name: 'A', quantity: 0 }, { name: 'A', quantity: 1.5 }, { name: 'A', price: -5 }, { name: 'A', price: 0 }, { name: 'A', price: 1.999 }, { name: 'A', price: 'x' }])(
    'still refuses %o', (i) => expect(issues({ restaurant_id, items: [i] })).toMatch(/items/));
  it('still needs a restaurant', () => expect(issues({ items: [{ name: 'A' }] })).toMatch(/restaurant_id/));
});

describe('other bodies', () => {
  it('a ping may nest its coordinates', () => {
    expect(LocationBody.parse({ location: here })).toEqual(here);
    expect(LocationBody.parse({ coords: { latitude: 12.97, longitude: 77.59 }, speed: 5 })).toEqual({ ...here, speed: 5 });
  });
  it('a support question may be called message or query', () => {
    expect(AskBody.parse({ message: 'Where is it?', orderId: restaurant_id })).toEqual({ question: 'Where is it?', order_id: restaurant_id });
    expect(AskBody.parse({ query: 'Where is it?' })).toEqual({ question: 'Where is it?' });
    expect(AskBody.safeParse({}).success).toBe(false);
  });
});
