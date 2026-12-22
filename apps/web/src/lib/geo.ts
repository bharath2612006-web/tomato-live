import type { P } from "@/components/map/map-canvas";
import { ahead, type LngLat, type Route } from "@/components/map/route";

const R = 6371000;
const rad = Math.PI / 180;

/** Straight-line metres between two points. */
export function haversine(a: P, b: P) {
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bearing(a: P, b: P) {
  const y = Math.sin((b.lng - a.lng) * rad) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lng - a.lng) * rad);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** The points still ahead on the way to `to`: along the path, or straight there when there is none. */
function pointsAhead(from: P, to: P, path: Route | null): P[] {
  const rest = path ? ahead(path.coordinates, [from.lng, from.lat]).slice(1) : [];
  return [...rest.map(([lng, lat]: LngLat) => ({ lat, lng })), to];
}

export function remaining(from: P, to: P, path: Route | null): number {
  let sum = 0, at = from;
  for (const next of pointsAhead(from, to, path)) {
    sum += haversine(at, next);
    at = next;
  }
  return sum;
}

/** The position after travelling `meters` towards `to`. */
export function advance(from: P, to: P, path: Route | null, meters: number): P {
  let at = from, left = meters;
  for (const next of pointsAhead(from, to, path)) {
    const d = haversine(at, next);
    if (d > left) {
      const k = left / d;
      return { lat: at.lat + (next.lat - at.lat) * k, lng: at.lng + (next.lng - at.lng) * k };
    }
    left -= d;
    at = next;
  }
  return to;
}
