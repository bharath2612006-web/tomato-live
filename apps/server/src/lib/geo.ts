import { latLngToCell } from 'h3-js';
import { config } from '../config';

export type LatLng = { lat: number; lng: number };

const R = 6_371_008.8; // mean Earth radius (m)
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in meters. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Approximate road distance: straight line x configurable road factor. */
export const roadDistance = (a: LatLng, b: LatLng) => haversine(a, b) * config.ROAD_FACTOR;

/** Travel minutes over road distance at the configured average speed. */
export const travelMinutes = (meters: number, kmph = config.AVG_SPEED_KMPH) => meters / 1000 / kmph * 60;

/** Random point within radiusM of center (uniform over the disc). */
export function jitter(center: LatLng, radiusM: number, rnd: () => number = Math.random): LatLng {
  const r = radiusM * Math.sqrt(rnd());
  const t = 2 * Math.PI * rnd();
  return {
    lat: center.lat + (r * Math.cos(t)) / 111_320,
    lng: center.lng + (r * Math.sin(t)) / (111_320 * Math.cos(rad(center.lat))),
  };
}

/** Move from a toward b by at most meters. */
export function stepToward(a: LatLng, b: LatLng, meters: number): LatLng {
  const d = haversine(a, b);
  if (d <= meters || d === 0) return { ...b };
  const f = meters / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}

export const zoneOf = (p: LatLng, res = config.SURGE_H3_RES) => latLngToCell(p.lat, p.lng, res);

/** SQL fragment: geography point from ($lng, $lat) parameters. */
export const geogPoint = (lngParam: number, latParam: number) =>
  `ST_SetSRID(ST_MakePoint($${lngParam}, $${latParam}), 4326)::geography`;
