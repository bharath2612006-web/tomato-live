"use client";

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import { useEffect, useRef } from "react";
import { mapColors } from "@/lib/css-color";
import { fitTo, Interpolator, MAP_FONT, MapCanvas, useMap, type P } from "./map-canvas";
import { riderEl, turn } from "./markers";
import { addRouteLayers, ahead, aim, empty, lngLat, removeLayers, removeRouteLayers, setLines, type Line, type Route } from "./route";

type Stop = { kind: "PICKUP" | "DROPOFF"; lat: number; lng: number; order_id: string };
type Props = { me: P | null; stops: Stop[]; path: Route | null; offer: { pickup: P; dropoff: P } | null; online?: boolean };

// Room for the location label above and the zoom buttons on the right.
const FRAME = { padding: { top: 60, bottom: 50, left: 50, right: 80 }, maxZoom: 15 }; // room for the zoom buttons on the right

function Layer({ me, stops, path, offer, online = true }: Props) {
  const map = useMap()!;
  const interp = useRef(new Interpolator()).current;
  const marker = useRef<maplibregl.Marker | null>(null);
  const live = useRef({ path, offer, dirty: true });
  const centered = useRef(false);
  const framed = useRef("");

  useEffect(() => {
    live.current = { path, offer, dirty: true };
  }, [path, offer]);

  useEffect(() => {
    const c = mapColors();
    addRouteLayers(map, "ride", c);
    map.addSource("stops", { type: "geojson", data: empty() });
    map.addLayer({ id: "stops-dot", type: "circle", source: "stops", paint: {
      "circle-radius": 15, "circle-color": ["match", ["get", "kind"], "PICKUP", c.ink, "OFFER", c.warning, c.accent], "circle-stroke-color": c.surface, "circle-stroke-width": 3,
    } });
    map.addLayer({ id: "stops-label", type: "symbol", source: "stops", layout: { "text-field": ["get", "n"], "text-font": MAP_FONT, "text-size": 14, "text-allow-overlap": true }, paint: { "text-color": ["match", ["get", "kind"], "OFFER", "#10231b", c.surface] } });
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (!live.current.dirty && !interp.moving()) return;
      const at = interp.get("me");
      if (!at) return;
      marker.current?.setLngLat(at);
      live.current.dirty = false;
      const { path, offer } = live.current;
      const lines: Line[] = [];
      if (path) {
        const coordinates = ahead(path.coordinates, at);
        const to = aim(map, coordinates);
        if (to != null && marker.current) turn(marker.current.getElement(), to);
        lines.push({ coordinates, estimated: path.basis !== "road_route" });
      }
      if (offer) lines.push({ coordinates: [at, lngLat(offer.pickup), lngLat(offer.dropoff)], estimated: true, color: c.warning });
      setLines(map, "ride", lines);
    };
    raf = requestAnimationFrame(tick);
    const redraw = () => { live.current.dirty = true; };
    map.on("rotate", redraw);
    return () => {
      map.off("rotate", redraw);
      cancelAnimationFrame(raf);
      marker.current?.remove();
      marker.current = null;
      removeLayers(map, ["stops-label", "stops-dot"], ["stops"]);
      removeRouteLayers(map, "ride");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    const point = (p: P, kind: string, n: string) => ({ type: "Feature" as const, properties: { kind, n }, geometry: { type: "Point" as const, coordinates: lngLat(p) } });
    (map.getSource("stops") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: [...stops.map((s, i) => point(s, s.kind, String(i + 1))), ...(offer ? [point(offer.pickup, "OFFER", "P"), point(offer.dropoff, "OFFER", "D")] : [])],
    });
  }, [stops, offer, map]);

  useEffect(() => {
    if (!me) return;
    interp.set("me", me.lng, me.lat, 1050);
    if (!centered.current) {
      centered.current = true;
      map.jumpTo({ center: lngLat(me), zoom: 14 });
    }
    // Show the rider together with what they are deciding on or heading to.
    const goal = offer ? [offer.pickup, offer.dropoff] : stops.slice(0, 1);
    const key = goal.map((g) => `${g.lat},${g.lng}`).join(";");
    if (key !== framed.current) {
      framed.current = key;
      if (goal.length) fitTo(map, [me, ...goal], FRAME);
      return;
    }
    // Then keep the rider in view: re-frame when the marker drifts to the edge of the map.
    if (map.isMoving()) return;
    const pt = map.project(lngLat(me));
    const { width, height } = map.getCanvas().getBoundingClientRect();
    const edge = goal.length ? 0.03 : 0.2;
    if (pt.x < width * edge || pt.x > width * (1 - edge) || pt.y < height * edge || pt.y > height * (1 - edge)) {
      if (goal.length) fitTo(map, [me, ...goal], FRAME);
      else map.easeTo({ center: lngLat(me), duration: 800 });
    }
  }, [me?.lat, me?.lng, stops, offer, map]); // eslint-disable-line react-hooks/exhaustive-deps

  // Grey while offline, green once online.
  useEffect(() => {
    if (!me) return;
    const at = marker.current?.getLngLat() ?? lngLat(me);
    marker.current?.remove();
    marker.current = new maplibregl.Marker({ element: riderEl({ label: "You", stale: !online }) }).setLngLat(at).addTo(map);
  }, [online, !me, map]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

export function RiderMap({ className, ...props }: Props & { className?: string }) {
  return (
    <MapCanvas className={className} zoom={14} tilted center={props.me ?? undefined}>
      <Layer {...props} />
    </MapCanvas>
  );
}
