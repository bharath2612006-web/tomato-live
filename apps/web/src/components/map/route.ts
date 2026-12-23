import type { GeoJSONSource, Map as MlMap } from "maplibre-gl";
import type { MapColors } from "@/lib/css-color";
import type { P } from "./map-canvas";

export type LngLat = [number, number];
/** A path from the API. `road_route` follows streets; the other basis is a straight line. */
export type Route = { coordinates: LngLat[]; distance_m: number; basis: "road_route" | "estimated_road_distance" };

const M_PER_DEG = 111_320;

/**
 * The part of a path still ahead of `at`, starting from `at`. Takes the first stretch that passes close
 * to it, because a trip to the restaurant and back can use the same street twice.
 */
export function ahead(path: LngLat[], at: LngLat): LngLat[] {
  if (path.length < 2) return path;
  const kx = Math.cos((at[1] * Math.PI) / 180);
  let best = { d: Infinity, i: 0, p: path[0]! };
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, ay] = path[i]!, [bx, by] = path[i + 1]!;
    const dx = (bx - ax) * kx, dy = by - ay;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((at[0] - ax) * kx * dx + (at[1] - ay) * dy) / len)) : 0;
    const p: LngLat = [ax + (bx - ax) * t, ay + (by - ay) * t];
    const d = Math.hypot((p[0] - at[0]) * kx, p[1] - at[1]) * M_PER_DEG;
    if (d < best.d) best = { d, i, p };
    else if (best.d < 40 && d > 200) break;
  }
  return [at, best.p, ...path.slice(best.i + 1)];
}

/** Direction on the screen, in degrees clockwise from up, of the first stretch of a path. Follows map turn and tilt. */
export function aim(map: MlMap, path: LngLat[]): number | null {
  const from = path[0];
  const to = from && path.find((p) => Math.hypot((p[0] - from[0]) * Math.cos((from[1] * Math.PI) / 180), p[1] - from[1]) * M_PER_DEG > 20);
  if (!to) return null;
  const a = map.project(from), b = map.project(to);
  return (Math.atan2(b.x - a.x, a.y - b.y) * 180) / Math.PI;
}

/** The first `share` (0 to 1) of a path, for drawing a route in. */
export function part(path: LngLat[], share: number): LngLat[] {
  if (share >= 1 || path.length < 2) return path;
  const seg = path.slice(1).map((p, i) => Math.hypot(p[0] - path[i]![0], p[1] - path[i]![1]));
  let left = seg.reduce((a, b) => a + b, 0) * Math.max(share, 0.001);
  const out = [path[0]!];
  for (const [i, len] of seg.entries()) {
    const a = path[i]!, b = path[i + 1]!;
    if (len >= left) {
      const k = len ? left / len : 0;
      return [...out, [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]];
    }
    out.push(b);
    left -= len;
  }
  return out;
}

export type Line = { coordinates: LngLat[]; estimated: boolean; color?: string };

/** Solid line for road routes, dashed line for straight estimates. */
export function addRouteLayers(map: MlMap, id: string, c: MapColors) {
  map.addSource(id, { type: "geojson", data: empty() });
  const layout = { "line-cap": "round", "line-join": "round" } as const;
  const color = ["coalesce", ["get", "color"], c.accent] as any;
  map.addLayer({ id: `${id}-casing`, type: "line", source: id, layout, paint: { "line-color": c.surface, "line-width": 10, "line-opacity": 0.95 } });
  map.addLayer({ id: `${id}-road`, type: "line", source: id, layout, filter: ["!", ["get", "estimated"]], paint: { "line-color": color, "line-width": 5.5 } });
  map.addLayer({ id: `${id}-estimate`, type: "line", source: id, layout, filter: ["get", "estimated"], paint: { "line-color": color, "line-width": 4, "line-dasharray": [1, 1.8] } });
}

export function setLines(map: MlMap, id: string, lines: Line[]) {
  (map.getSource(id) as GeoJSONSource | undefined)?.setData({
    type: "FeatureCollection",
    features: lines.filter((l) => l.coordinates.length > 1).map((l) => ({
      type: "Feature",
      properties: { estimated: l.estimated, ...(l.color ? { color: l.color } : {}) },
      geometry: { type: "LineString", coordinates: l.coordinates },
    })),
  });
}

export function removeLayers(map: MlMap, layers: string[], sources: string[]) {
  if (!map.getStyle()) return;
  for (const l of layers) if (map.getLayer(l)) map.removeLayer(l);
  for (const s of sources) if (map.getSource(s)) map.removeSource(s);
}
export const removeRouteLayers = (map: MlMap, id: string) => removeLayers(map, [`${id}-estimate`, `${id}-road`, `${id}-casing`], [id]);

export const empty = () => ({ type: "FeatureCollection" as const, features: [] });
export const lngLat = (p: P): LngLat => [p.lng, p.lat];
