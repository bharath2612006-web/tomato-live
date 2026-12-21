import type { Db } from '../../db/pool';

/** Columns for the public order representation (coordinates unpacked). */
export const ORDER_COLUMNS = `
  o.id, o.status, o.payment_status, o.total, o.subtotal, o.delivery_fee, o.currency,
  o.customer_id, o.restaurant_id, o.rider_id, o.notes, o.dropoff_address, o.zone,
  ST_Y(o.pickup_location::geometry) as pickup_lat, ST_X(o.pickup_location::geometry) as pickup_lng,
  ST_Y(o.dropoff_location::geometry) as dropoff_lat, ST_X(o.dropoff_location::geometry) as dropoff_lng,
  o.dispatch_attempts, o.created_at, o.paid_at, o.accepted_at, o.ready_at, o.assigned_at,
  o.picked_up_at, o.delivered_at, o.cancelled_at, o.cancel_reason, o.cancelled_by, o.updated_at,
  r.name as restaurant_name, r.prep_minutes, r.address as restaurant_address,
  cu.name as customer_name, ru.name as rider_name`;

export const ORDER_FROM = `
  orders o
  join restaurants r on r.id = o.restaurant_id
  join users cu on cu.id = o.customer_id
  left join users ru on ru.id = o.rider_id`;

export function serializeOrder(row: any, items?: any[], opts: { includeCustomer?: boolean } = {}) {
  return {
    id: row.id,
    status: row.status,
    total: row.total,
    subtotal: row.subtotal,
    delivery_fee: row.delivery_fee,
    currency: row.currency,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    restaurant: { id: row.restaurant_id, name: row.restaurant_name, address: row.restaurant_address, prep_minutes: row.prep_minutes },
    rider: row.rider_id ? { id: row.rider_id, name: row.rider_name } : null,
    ...(opts.includeCustomer !== false ? { customer: { id: row.customer_id, name: row.customer_name } } : {}),
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng, address: row.dropoff_address },
    notes: row.notes,
    items: items?.map((i) => ({ id: i.id, menu_item_id: i.menu_item_id, name: i.name, unit_price: i.unit_price, quantity: i.quantity })),
    dispatch_attempts: row.dispatch_attempts,
    cancel_reason: row.cancel_reason,
    cancelled_by: row.cancelled_by,
    created_at: row.created_at,
    paid_at: row.paid_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    updated_at: row.updated_at,
  };
}

export async function loadOrder(db: Db, id: string) {
  const r = await db.query(`select ${ORDER_COLUMNS} from ${ORDER_FROM} where o.id = $1`, [id]);
  if (!r.rows[0]) return undefined;
  const items = await db.query(`select id, menu_item_id, name, unit_price, quantity from order_items where order_id=$1 order by name`, [id]);
  return serializeOrder(r.rows[0], items.rows);
}
