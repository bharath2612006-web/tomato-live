import { z } from 'zod';
import { Lat, Lng, num } from '../../lib/http';

/**
 * The brief does not define the order body, so common spellings are read as what they clearly mean
 * and turned into one canonical shape. Anything that would have to be guessed is refused.
 */
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** restaurantId -> restaurant_id. An exact snake_case key wins over its camelCase twin. */
function snakeKeys(v: Record<string, any>) {
  const out: Record<string, any> = {};
  for (const [k, x] of Object.entries(v)) {
    const s = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    if (s === k || !(s in v)) out[s] = x;
  }
  return out;
}

const latOf = (v: Record<string, any>) => v.lat ?? v.latitude;
const lngOf = (v: Record<string, any>) => v.lng ?? v.lon ?? v.long ?? v.longitude;

// First match wins.
const PLACE_KEYS = ['delivery_location', 'dropoff', 'dropoff_location', 'drop', 'drop_location', 'delivery', 'destination', 'customer_location', 'location', 'delivery_address', 'address'];
const FLAT_PREFIXES = ['delivery_', 'dropoff_', 'drop_', ''];
/** The pickup is always the restaurant, so a caller repeating it changes nothing. */
const PICKUP_KEY = /^(?:pick_?up|restaurant|origin|from)/;

function readPlace(b: Record<string, any>) {
  let place: unknown;
  let address: string | undefined;
  for (const k of PLACE_KEYS) {
    const v = b[k];
    if (v == null) continue;
    if (typeof v === 'string' && k.endsWith('address')) address ??= v;
    else {
      place ??= isObject(v) ? { lat: latOf(v), lng: lngOf(v) } : v;
      if (isObject(v) && typeof v.address === 'string') address ??= v.address;
    }
  }
  for (const p of FLAT_PREFIXES) {
    const lat = b[`${p}lat`] ?? b[`${p}latitude`];
    const lng = b[`${p}lng`] ?? b[`${p}lon`] ?? b[`${p}longitude`];
    if (lat != null || lng != null) place ??= { lat, lng };
  }
  return { place, address };
}

const asNumber = (v: unknown) => (typeof v === 'string' && v.trim() ? Number(v) : v);
/** Rupees to paise when that is exact; otherwise left as it is for validation to refuse. */
function toPaise(v: unknown) {
  const n = asNumber(v);
  if (typeof n !== 'number') return v;
  const paise = Math.round(n * 100);
  return Math.abs(n * 100 - paise) < 1e-6 ? paise : v;
}

/** Do the amounts add up only if the whole numbers are paise and the decimal ones rupees? Then the request mixes both. */
function contradicts(items: any[], [total, ...prices]: unknown[]) {
  if (![total, ...prices].every((p) => typeof p === 'number')) return false;
  const paise = (p: number) => (Number.isInteger(p) ? p : p * 100);
  const sum = (as: (p: number) => number) => items.reduce((s, i, n) => s + as(prices[n] as number) * Number(i.quantity), 0);
  const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
  return near(sum(paise), paise(total as number)) && !near(sum((p) => p * 100), (total as number) * 100);
}

function readItem(raw: unknown) {
  if (typeof raw === 'string') return { name: raw, quantity: 1 };
  if (!isObject(raw)) return raw;
  const v = snakeKeys(raw);
  const other = v.item_id ?? v.product_id ?? v.sku ?? v.id; // may be the caller's own id, not ours
  const ours = other != null && UUID.test(String(other));
  return {
    menu_item_id: v.menu_item_id ?? (ours ? other : undefined),
    name: v.name ?? v.title ?? (other != null && !ours ? String(other) : undefined),
    price: v.price ?? v.unit_price,
    quantity: v.quantity ?? v.qty ?? 1,
  };
}

function normalise(raw: unknown, ctx: z.RefinementCtx) {
  if (!isObject(raw)) return raw;
  const b = snakeKeys(raw);
  const { place, address } = readPlace(b);
  for (const [k, v] of Object.entries(b)) {
    if (isObject(v) && !PLACE_KEYS.includes(k) && !PICKUP_KEY.test(k) && (latOf(v) != null || lngOf(v) != null)) {
      ctx.addIssue({ code: 'custom', path: [k], message: `${k} holds coordinates but is not a known field; send the delivery place as delivery_location` });
    }
  }

  let total = b.total ?? b.amount;
  let items = Array.isArray(b.items) ? b.items.map(readItem) : b.items ?? undefined;
  if (Array.isArray(items) && !items.length && total != null) items = undefined;
  // Whole numbers are paise. Paise have no decimals, so one decimal price means the request is in rupees.
  const prices = [total, ...(Array.isArray(items) ? items.map((i) => (isObject(i) ? i.price : undefined)) : [])].map(asNumber);
  if (prices.some((p) => typeof p === 'number' && Number.isFinite(p) && !Number.isInteger(p))) {
    if (Array.isArray(items) && contradicts(items, prices)) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: 'some amounts are in paise and others in rupees; send every amount in paise' });
    }
    total = toPaise(total);
    if (Array.isArray(items)) items = items.map((i) => (isObject(i) ? { ...i, price: toPaise(i.price) } : i));
  }
  return { restaurant_id: b.restaurant_id, items, delivery_location: place, delivery_address: address, notes: b.notes, total };
}

const Money = num(z.number().int().positive().max(10_000_000)).optional();
const Item = z.object({
  menu_item_id: z.uuid().optional(),
  name: z.string().trim().min(1).max(120).optional().describe('An item on the menu, or any name together with a price'),
  price: Money.describe('Paise, at most 10000000, or rupees if any price in the request has decimals. Evaluation mode only; menu prices are used otherwise.'),
  quantity: num(z.number().int().min(1).max(50)),
}).refine((i) => i.menu_item_id || i.name, { message: 'each item needs menu_item_id or name' });

export const CreateOrderBody = z.preprocess(normalise, z.object({
  restaurant_id: z.uuid(),
  items: z.array(Item).min(1).max(30).optional().describe('May be left out in evaluation mode only: the first menu item is used'),
  delivery_location: z.object({ lat: Lat, lng: Lng }).optional(),
  delivery_address: z.string().max(300).optional(),
  notes: z.string().max(500).optional(),
  total: Money.describe('Evaluation mode only: the exact amount of a quick order'),
}));
export type CreateOrderInput = z.infer<typeof CreateOrderBody>;
