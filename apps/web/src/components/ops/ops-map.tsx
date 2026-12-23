"use client";

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, MapLayerMouseEvent } from "maplibre-gl";
import { useEffect, useRef } from "react";
import { MAP_FONT, fitTo, useMap, type Interpolator } from "@/components/map/map-canvas";
import { riderImage, rippleEl } from "@/components/map/markers";
import { ahead, empty, removeLayers } from "@/components/map/route";
import { mapColors } from "@/lib/css-color";
import { riderState, type Layers, type MapData, type Selection } from "./types";

/** All operational layers on one MapLibre map; rider dots are eased between real pings. */
export function OpsMapLayers({ data, layers, statuses, interp, selection, follow, signal, onSelect }: {
  data: MapData | undefined;
  layers: Layers;
  statuses: Set<string>;
  interp: Interpolator;
  selection: Selection;
  follow: string | null;
  /** The latest live event about an order. */
  signal: { orderId: string; color: string } | null;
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
  const dataRef = useRef(data);
  dataRef.current = data;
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

    const level = (high: any, elevated: any, normal: any): any => ["match", ["get", "level"], "HIGH", high, "ELEVATED", elevated, normal];
    map.addLayer({ id: "zones-fill", type: "fill", source: "zones", paint: { "fill-color": level(c.accent, c.warning, c.success), "fill-opacity": level(0.22, 0.16, 0.03) } });
    map.addLayer({ id: "zones-line", type: "line", source: "zones", paint: { "line-color": level(c.accent, c.warning, c.success), "line-opacity": level(0.9, 0.8, 0.22), "line-width": level(2, 2, 1) } });
    // Solid lines follow roads; dashed lines are straight estimates.
    for (const [id, estimated] of [["routes-road", false], ["routes-estimate", true]] as const) {
      map.addLayer({ id, type: "line", source: "routes", filter: ["==", ["get", "estimated"], estimated], layout: { "line-cap": "round", "line-join": "round" }, paint: {
        "line-color": ["case", ["get", "selected"], c.accent, ["get", "batched"], c.batch, c.ink], "line-width": ["case", ["get", "selected"], 6, ["get", "batched"], 3, 2],
        "line-opacity": ["case", ["get", "selected"], 0.95, ["get", "batched"], 0.85, 0.3], ...(estimated ? { "line-dasharray": [1.2, 1.6] } : {}),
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
      "circle-color": c.warning, "circle-radius": 17, "circle-opacity": 0.3,
    } });
    // Solid: nobody has been asked. Hollow: a rider has an offer for it.
    map.addLayer({ id: "orders-waiting", type: "circle", source: "orders", filter: ["==", ["get", "kind"], "waiting"], paint: {
      "circle-color": ["case", ["get", "offer"], c.surface, c.warning], "circle-radius": ["case", ["get", "selected"], 10, 8], "circle-stroke-color": ["case", ["get", "offer"], c.warning, c.ink], "circle-stroke-width": ["case", ["get", "offer"], 4, 2],
    } });
    map.addLayer({ id: "riders-halo", type: "circle", source: "riders", filter: ["get", "selected"], paint: {
      "circle-color": c.accent, "circle-radius": 24, "circle-opacity": 0.22, "circle-stroke-color": c.accent, "circle-stroke-width": 2,
    } });
    const fills = { busy: c.accent, available: c.available, offline: c.muted };
    for (const [state, fill] of Object.entries(fills)) {
      for (const pointing of [true, false]) {
        const id = `rider-${state}${pointing ? "-moving" : ""}`;
        if (map.hasImage(id)) map.removeImage(id);
        map.addImage(id, riderImage(fill, "#ffffff", pointing), { pixelRatio: 2 });
      }
    }
    map.addLayer({ id: "riders-dot", type: "symbol", source: "riders", layout: {
      "icon-image": ["concat", "rider-", ["get", "state"], ["case", ["get", "moving"], "-moving", ""]],
      "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.6, 13, 0.95, 16, 1.35],
      "icon-rotate": ["get", "heading"], "icon-rotation-alignment": "map", "icon-pitch-alignment": "viewport", "icon-allow-overlap": true, "icon-ignore-placement": true,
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
        features.push({ type: "Feature", geometry: { type: "Point", coordinates: p }, properties: { id, state, heading: interp.heading(id) ?? 0, moving: interp.heading(id) !== null, selected: s?.kind === "rider" && s.id === id } });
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

  // Open on the activity, not on the whole district.
  const framed = useRef(false);
  useEffect(() => {
    if (framed.current || !data?.orders.length) return;
    framed.current = true;
    fitTo(map, data.orders.flatMap((o) => [{ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.dropoff_lat, lng: o.dropoff_lng }]), { padding: { top: 70, bottom: 30, left: 40, right: 60 }, maxZoom: 14.5 });
  }, [data, map]);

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

  // A ring where each live event happened. Capped, so a burst cannot flood the page.
  const ripples = useRef(0);
  useEffect(() => {
    if (!signal || ripples.current >= 14) return;
    const o = dataRef.current?.orders.find((x) => x.id === signal.orderId);
    if (!o) return;
    const at: [number, number] = o.status === "PICKED_UP" ? [o.dropoff_lng, o.dropoff_lat] : [o.pickup_lng, o.pickup_lat];
    const marker = new maplibregl.Marker({ element: rippleEl(signal.color) }).setLngLat(at).addTo(map);
    ripples.current++;
    setTimeout(() => { marker.remove(); ripples.current--; }, 1150);
  }, [signal, map]);

  return null;
}
