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

export type Line = { coordinates: LngLat[]; estimated: boolean; color?: string };

/** Solid line for road routes, dashed line for straight estimates. */
export function addRouteLayers(map: MlMap, id: string, c: MapColors) {
  map.addSource(id, { type: "geojson", data: empty() });
  const layout = { "line-cap": "round", "line-join": "round" } as const;
  const color = ["coalesce", ["get", "color"], c.accent] as any;
  map.addLayer({ id: `${id}-casing`, type: "line", source: id, layout, paint: { "line-color": c.surface, "line-width": 7, "line-opacity": 0.9 } });
  map.addLayer({ id: `${id}-road`, type: "line", source: id, layout, filter: ["!", ["get", "estimated"]], paint: { "line-color": color, "line-width": 4 } });
  map.addLayer({ id: `${id}-estimate`, type: "line", source: id, layout, filter: ["get", "estimated"], paint: { "line-color": color, "line-width": 3, "line-dasharray": [1, 1.8] } });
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
