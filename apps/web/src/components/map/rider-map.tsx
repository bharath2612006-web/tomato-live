"use client";

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import { useEffect, useRef } from "react";
import { Interpolator, MapCanvas, useMap } from "./map-canvas";
import { riderEl } from "./markers";

type P = { lat: number; lng: number };
type Stop = { kind: "PICKUP" | "DROPOFF"; lat: number; lng: number; order_id: string };

function Layer({ me, stops, offer, online = true }: { me: P | null; stops: Stop[]; offer: { pickup: P; dropoff: P } | null; online?: boolean }) {
  const map = useMap()!;
  const interp = useRef(new Interpolator()).current;
  const marker = useRef<maplibregl.Marker | null>(null);
  const data = useRef({ stops, offer });
  data.current = { stops, offer };
  const centered = useRef(false);

  useEffect(() => {
    map.addSource("rr", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addSource("rs", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "rr-offer", type: "line", source: "rr", filter: ["==", ["get", "k"], "offer"], layout: { "line-cap": "round" }, paint: { "line-color": "#2563a8", "line-width": 3, "line-dasharray": [1, 1.5] } });
    map.addLayer({ id: "rr-route", type: "line", source: "rr", filter: ["==", ["get", "k"], "route"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#d7322d", "line-width": 4, "line-dasharray": [1, 1.4] } });
    map.addLayer({ id: "rs-dot", type: "circle", source: "rs", paint: {
      "circle-radius": 11, "circle-color": ["case", ["==", ["get", "kind"], "PICKUP"], "#18181b", ["==", ["get", "kind"], "OFFER"], "#2563a8", "#d7322d"], "circle-stroke-color": "#fff", "circle-stroke-width": 2,
    } });
    map.addLayer({ id: "rs-label", type: "symbol", source: "rs", layout: { "text-field": ["get", "n"], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-allow-overlap": true }, paint: { "text-color": "#fff" } });
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const p = interp.get("me");
      if (p) marker.current?.setLngLat(p);
      const { stops, offer } = data.current;
      const lines: any[] = [];
      if (p && stops.length) lines.push({ type: "Feature", properties: { k: "route" }, geometry: { type: "LineString", coordinates: [p, ...stops.map((s) => [s.lng, s.lat])] } });
      if (p && offer) lines.push({ type: "Feature", properties: { k: "offer" }, geometry: { type: "LineString", coordinates: [p, [offer.pickup.lng, offer.pickup.lat], [offer.dropoff.lng, offer.dropoff.lat]] } });
      (map.getSource("rr") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: lines });
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      marker.current?.remove();
      marker.current = null;
      if (!map.getStyle()) return;
      for (const l of ["rs-label", "rs-dot", "rr-route", "rr-offer"]) if (map.getLayer(l)) map.removeLayer(l);
      for (const s of ["rr", "rs"]) if (map.getSource(s)) map.removeSource(s);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    const feats: any[] = stops.map((s, i) => ({ type: "Feature", properties: { kind: s.kind, n: String(i + 1) }, geometry: { type: "Point", coordinates: [s.lng, s.lat] } }));
    if (offer) {
      feats.push({ type: "Feature", properties: { kind: "OFFER", n: "P" }, geometry: { type: "Point", coordinates: [offer.pickup.lng, offer.pickup.lat] } });
      feats.push({ type: "Feature", properties: { kind: "OFFER", n: "D" }, geometry: { type: "Point", coordinates: [offer.dropoff.lng, offer.dropoff.lat] } });
    }
    (map.getSource("rs") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: feats });
  }, [stops, offer, map]);

  useEffect(() => {
    if (!me) return;
    interp.set("me", me.lng, me.lat, 950);
    if (!marker.current) marker.current = new maplibregl.Marker({ element: riderEl({ label: "You", stale: !online }) }).setLngLat([me.lng, me.lat]).addTo(map);
    if (!centered.current) {
      centered.current = true;
      map.jumpTo({ center: [me.lng, me.lat], zoom: 14 });
      return;
    }
    // Keep the rider in view: re-centre when the marker drifts out of the middle of the map.
    const pt = map.project([me.lng, me.lat]);
    const { width, height } = map.getCanvas().getBoundingClientRect();
    if (pt.x < width * 0.2 || pt.x > width * 0.8 || pt.y < height * 0.2 || pt.y > height * 0.8) map.easeTo({ center: [me.lng, me.lat], duration: 800 });
  }, [me?.lat, me?.lng, map]); // eslint-disable-line react-hooks/exhaustive-deps

  // Grey while offline, green once online: rebuild the marker element when availability changes.
  useEffect(() => {
    if (!map || !marker.current) return;
    const at = marker.current.getLngLat();
    marker.current.remove();
    marker.current = new maplibregl.Marker({ element: riderEl({ label: "You", stale: !online }) }).setLngLat(at).addTo(map);
  }, [online, map]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

export function RiderMap(props: { me: P | null; stops: Stop[]; offer: { pickup: P; dropoff: P } | null; online?: boolean; className?: string }) {
  return (
    <MapCanvas className={props.className} zoom={14} center={props.me ?? undefined}>
      <Layer {...props} />
    </MapCanvas>
  );
}
