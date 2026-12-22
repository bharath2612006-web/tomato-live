import type { LngLat, Route } from "@/components/map/route";

export type MapRider = { id: string; name: string; capacity: number; load: number; availability: string; lat: number; lng: number; heading: number | null; last_seen: string; online: boolean };
export type MapRestaurant = { id: string; name: string; cuisine: string | null; lat: number; lng: number };
export type MapOrder = {
  id: string; status: string; payment_status: string; rider_id: string | null; restaurant_id: string; total: number; created_at: string; ready_at: string | null;
  restaurant_name: string; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; offer_pending: boolean;
};
export type RouteStop = { order_id: string; kind: "PICKUP" | "DROPOFF"; lat: number; lng: number; at_m: number; at_min: number };
export type MapRoute = { rider_id: string; stops: RouteStop[]; total_distance_m: number; batched: boolean; extra_distance_m: number | null; basis: Route["basis"]; geometry: LngLat[] | null };
export type Zone = {
  zone: string; center: { lat: number; lng: number }; boundary: Array<[number, number]>; waiting_orders: number; pending_offers: number;
  available_capacity: number; idle_riders: number; arrivals_per_min: number; avg_dispatch_delay_s: number | null; ratio: number; level: "NORMAL" | "ELEVATED" | "HIGH";
  radius_m: number; explanation: string; suggestion?: string;
};
export type MapData = { riders: MapRider[]; restaurants: MapRestaurant[]; orders: MapOrder[]; routes: MapRoute[]; zones: Zone[] };

export type Selection = { kind: "rider" | "order" | "restaurant" | "zone"; id: string } | null;

export type Layers = { available: boolean; busy: boolean; offline: boolean; restaurants: boolean; orders: boolean; routes: boolean; zones: boolean };
export const DEFAULT_LAYERS: Layers = { available: true, busy: true, offline: false, restaurants: true, orders: true, routes: true, zones: true };

export const riderState = (r: { online: boolean; load: number; capacity: number }) => (!r.online ? "offline" : r.load > 0 ? "busy" : "available");
