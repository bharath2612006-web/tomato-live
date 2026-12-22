"use client";

import type { GeoJSONSource, MapLayerMouseEvent } from "maplibre-gl";
import { useEffect, useRef } from "react";
import { MAP_FONT, useMap, type Interpolator } from "@/components/map/map-canvas";
import { ahead, empty, removeLayers } from "@/components/map/route";
import { mapColors } from "@/lib/css-color";
import { riderState, type Layers, type MapData, type Selection } from "./types";

/** All operational layers on one MapLibre map; rider dots are eased between real pings. */
export function OpsMapLayers({ data, layers, statuses, interp, selection, follow, onSelect }: {
  data: MapData | undefined;
  layers: Layers;
  statuses: Set<string>;
  interp: Interpolator;
  selection: Selection;
  follow: string | null;
  onSelect: (s: Selection) => void;
}) {
  const map = useMap()!;
  const states = useRef(new Map<string, ReturnType<typeof riderState>>());
  const sel = useRef<Selection>(selection);
  sel.current = selection;
  const followRef = useRef(follow);
  followRef.current = follow;
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const dirty = useRef(true);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  // One-time sources and layers.
  useEffect(() => {
    const c = mapColors();
    const offs: Array<() => void> = [];
    const on = (type: string, layerOrFn: any, fn?: any) => {
      if (fn) { map.on(type as any, layerOrFn, fn); offs.push(() => map.off(type as any, layerOrFn, fn)); }
      else { map.on(type as any, layerOrFn); offs.push(() => map.off(type as any, layerOrFn)); }
    };
    const src = (id: string, extra: object = {}) => map.addSource(id, { type: "geojson", data: empty(), ...extra } as any);
    src("zones");
    src("routes");
    src("restaurants", { cluster: true, clusterRadius: 38, clusterMaxZoom: 14 });
    src("orders");
    src("riders");

    map.addLayer({ id: "zones-fill", type: "fill", source: "zones", paint: {
      "fill-color": ["match", ["get", "level"], "HIGH", c.accent, "ELEVATED", c.warning, c.success],
      "fill-opacity": ["match", ["get", "level"], "HIGH", 0.2, "ELEVATED", 0.13, 0.035],
    } });
    map.addLayer({ id: "zones-line", type: "line", source: "zones", paint: {
      "line-color": ["match", ["get", "level"], "HIGH", c.accent, "ELEVATED", c.warning, c.success],
      "line-opacity": ["match", ["get", "level"], "NORMAL", 0.25, 0.6], "line-width": 1,
    } });
    // Solid lines follow roads; dashed lines are straight estimates.
    for (const [id, estimated] of [["routes-road", false], ["routes-estimate", true]] as const) {
      map.addLayer({ id, type: "line", source: "routes", filter: ["==", ["get", "estimated"], estimated], layout: { "line-cap": "round", "line-join": "round" }, paint: {
        "line-color": ["case", ["get", "batched"], c.batch, c.ink], "line-width": ["case", ["get", "selected"], 4, 2],
        "line-opacity": ["case", ["get", "selected"], 0.95, ["get", "batched"], 0.6, 0.35], ...(estimated ? { "line-dasharray": [1.2, 1.6] } : {}),
      } });
    }
    map.addLayer({ id: "rest-cluster", type: "circle", source: "restaurants", filter: ["has", "point_count"], paint: {
      "circle-color": c.ink, "circle-radius": ["step", ["get", "point_count"], 12, 10, 15, 30, 19], "circle-stroke-color": c.surface, "circle-stroke-width": 2, "circle-opacity": 0.9,
    } });
    map.addLayer({ id: "rest-cluster-count", type: "symbol", source: "restaurants", filter: ["has", "point_count"], layout: {
      "text-field": ["get", "point_count_abbreviated"], "text-font": MAP_FONT, "text-size": 11, "text-allow-overlap": true,
    }, paint: { "text-color": c.surface } });
    map.addLayer({ id: "rest-point", type: "circle", source: "restaurants", filter: ["!", ["has", "point_count"]], paint: {
      "circle-color": c.ink, "circle-radius": ["case", ["boolean", ["get", "selected"], false], 8, 6], "circle-stroke-color": c.surface, "circle-stroke-width": 2,
    } });
    map.addLayer({ id: "orders-drop", type: "circle", source: "orders", filter: ["==", ["get", "kind"], "drop"], paint: {
      "circle-color": c.surface, "circle-radius": ["case", ["get", "selected"], 6, 4], "circle-stroke-color": c.accent, "circle-stroke-width": 2,
    } });
    map.addLayer({ id: "orders-waiting-halo", type: "circle", source: "orders", filter: ["==", ["get", "kind"], "waiting"], paint: {
      "circle-color": ["case", ["get", "offer"], c.info, c.warning], "circle-radius": 13, "circle-opacity": 0.16,
    } });
    map.addLayer({ id: "orders-waiting", type: "circle", source: "orders", filter: ["==", ["get", "kind"], "waiting"], paint: {
      "circle-color": ["case", ["get", "offer"], c.info, c.warning], "circle-radius": ["case", ["get", "selected"], 8, 6], "circle-stroke-color": c.surface, "circle-stroke-width": 2,
    } });
    map.addLayer({ id: "riders-halo", type: "circle", source: "riders", paint: {
      "circle-color": ["match", ["get", "state"], "busy", c.accent, "available", c.success, c.muted],
      "circle-radius": ["case", ["get", "selected"], 16, 10], "circle-opacity": ["case", ["get", "selected"], 0.25, 0.14],
    } });
    map.addLayer({ id: "riders-dot", type: "circle", source: "riders", paint: {
      "circle-color": ["match", ["get", "state"], "busy", c.accent, "available", c.success, c.muted],
      "circle-radius": ["case", ["get", "selected"], 7.5, 5.5], "circle-stroke-color": ["case", ["get", "selected"], c.ink, c.surface], "circle-stroke-width": ["case", ["get", "selected"], 2.5, 1.5],
    } });

    const click = (kind: "rider" | "order" | "restaurant" | "zone") => (e: MapLayerMouseEvent) => {
      const f = e.features?.[0];
      if (!f) return;
      e.preventDefault();
      onSelectRef.current({ kind, id: String(f.properties.id) });
    };
    const handlers: Array<[string, (e: MapLayerMouseEvent) => void]> = [
      ["riders-dot", click("rider")], ["orders-waiting", click("order")], ["orders-drop", click("order")], ["rest-point", click("restaurant")],
    ];
    for (const [layer, h] of handlers) {
      on("click", layer, h);
      on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
      on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
    }
    const zoneClick = (e: MapLayerMouseEvent) => {
      if (e.defaultPrevented) return;
      const f = e.features?.[0];
      if (f) onSelectRef.current({ kind: "zone", id: String(f.properties.id) });
    };
    on("click", "zones-fill", zoneClick);
    on("click", "rest-cluster", async (e: MapLayerMouseEvent) => {
      const f = e.features?.[0];
      if (!f) return;
      e.preventDefault();
      const zoom = await (map.getSource("restaurants") as GeoJSONSource).getClusterExpansionZoom(f.properties.cluster_id);
      map.easeTo({ center: (f.geometry as any).coordinates, zoom });
    });
    on("click", (e: MapLayerMouseEvent) => {
      if (!e.defaultPrevented && !map.queryRenderedFeatures(e.point, { layers: ["zones-fill"] }).length) onSelectRef.current(null);
    });

    let raf = 0;
    let last = 0;
    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      if (t - last < 33 || (!dirty.current && !interp.moving())) return;
      last = t;
      dirty.current = false;
      const L = layersRef.current;
      const s = sel.current;
      const features: any[] = [];
      for (const [id, state] of states.current) {
        if (!L[state]) continue;
        const p = interp.get(id);
        if (!p) continue;
        features.push({ type: "Feature", geometry: { type: "Point", coordinates: p }, properties: { id, state, selected: s?.kind === "rider" && s.id === id } });
      }
      (map.getSource("riders") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features });
      const f = followRef.current;
      if (f) {
        const p = interp.get(f);
        if (p) map.jumpTo({ center: p });
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      for (const off of offs) off();
      removeLayers(
        map,
        ["riders-dot", "riders-halo", "orders-waiting", "orders-waiting-halo", "orders-drop", "rest-point", "rest-cluster-count", "rest-cluster", "routes-estimate", "routes-road", "zones-line", "zones-fill"],
        ["riders", "orders", "restaurants", "routes", "zones"],
      );
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  // Static layers follow the polled snapshot.
  useEffect(() => {
    if (!data) return;
    const s = selection;
    const isSel = (kind: string, id: string) => s?.kind === kind && s.id === id;

    const seen = new Set<string>();
    for (const r of data.riders) {
      seen.add(r.id);
      states.current.set(r.id, riderState(r));
      if (!interp.has(r.id)) interp.set(r.id, r.lng, r.lat, 0);
    }
    for (const id of [...states.current.keys()]) if (!seen.has(id)) { states.current.delete(id); interp.delete(id); }
    dirty.current = true;

    const set = (id: string, features: any[]) => (map.getSource(id) as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features });
    set("zones", layers.zones ? data.zones.map((z) => ({
      type: "Feature", properties: { id: z.zone, level: z.level },
      geometry: { type: "Polygon", coordinates: [z.boundary.map(([a, b]) => [a, b])] },
    })) : []);
    // Restaurants without open orders would bury the live activity (every test run leaves its own).
    const open = new Set(data.orders.map((o) => o.restaurant_id));
    set("restaurants", layers.restaurants ? data.restaurants.filter((r) => open.has(r.id)).map((r) => ({
      type: "Feature", properties: { id: r.id, selected: isSel("restaurant", r.id) }, geometry: { type: "Point", coordinates: [r.lng, r.lat] },
    })) : []);
    const orderFeatures: any[] = [];
    if (layers.orders) {
      for (const o of data.orders) {
        if (!statuses.has(o.status)) continue;
        if (!o.rider_id && o.status === "READY") {
          orderFeatures.push({ type: "Feature", properties: { id: o.id, kind: "waiting", offer: o.offer_pending, selected: isSel("order", o.id) }, geometry: { type: "Point", coordinates: [o.pickup_lng, o.pickup_lat] } });
        } else if (o.rider_id) {
          orderFeatures.push({ type: "Feature", properties: { id: o.id, kind: "drop", selected: isSel("order", o.id) }, geometry: { type: "Point", coordinates: [o.dropoff_lng, o.dropoff_lat] } });
        }
      }
    }
    set("orders", orderFeatures);
    const selOrderRider = s?.kind === "order" ? data.orders.find((o) => o.id === s.id)?.rider_id : null;
    set("routes", layers.routes ? data.routes.filter((r) => r.stops?.length).map((r) => {
      const start = interp.get(r.rider_id);
      const path = r.geometry ?? r.stops.map((st): [number, number] => [st.lng, st.lat]);
      const coords = !start ? path : r.geometry ? ahead(path, start) : [start, ...path];
      const selected = (s?.kind === "rider" && s.id === r.rider_id) || selOrderRider === r.rider_id;
      return { type: "Feature", properties: { id: r.rider_id, batched: r.batched, estimated: !r.geometry, selected }, geometry: { type: "LineString", coordinates: coords } };
    }).filter((f) => f.geometry.coordinates.length > 1) : []);
  }, [data, layers, statuses, selection, map, interp]);

  useEffect(() => {
    dirty.current = true;
  }, [layers, selection]);

  return null;
}
