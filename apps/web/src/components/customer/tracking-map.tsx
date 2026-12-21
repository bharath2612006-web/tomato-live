"use client";

import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import { useEffect, useRef } from "react";
import { Interpolator, MapCanvas, fitTo, useMap } from "@/components/map/map-canvas";
import { homeEl, restaurantEl, riderEl } from "@/components/map/markers";

type P = { lat: number; lng: number };

function Layer({ pickup, dropoff, rider, stage, stale }: { pickup: P; dropoff: P; rider: P | null; stage: string; stale: boolean }) {
  const map = useMap()!;
  const interp = useRef(new Interpolator()).current;
  const riderMarker = useRef<maplibregl.Marker | null>(null);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const fitted = useRef(false);

  useEffect(() => {
    const r = new maplibregl.Marker({ element: restaurantEl() }).setLngLat([pickup.lng, pickup.lat]).addTo(map);
    const h = new maplibregl.Marker({ element: homeEl(), anchor: "bottom" }).setLngLat([dropoff.lng, dropoff.lat]).addTo(map);
    map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#ffffff", "line-width": 7, "line-opacity": 0.9 } });
    map.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#d7322d", "line-width": 3.5, "line-dasharray": [1, 1.6] } });

    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const p = interp.get("rider");
      if (p && riderMarker.current) riderMarker.current.setLngLat(p);
      const st = stageRef.current;
      const coords: number[][] = [];
      if (p && st === "TO_RESTAURANT") coords.push(p, [pickup.lng, pickup.lat], [dropoff.lng, dropoff.lat]);
      else if (p && st === "TO_CUSTOMER") coords.push(p, [dropoff.lng, dropoff.lat]);
      else if (st !== "DONE") coords.push([pickup.lng, pickup.lat], [dropoff.lng, dropoff.lat]);
      (map.getSource("route") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: coords.length ? [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } }] : [] });
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      r.remove();
      h.remove();
      riderMarker.current?.remove();
      riderMarker.current = null;
      if (map.getStyle()) {
        if (map.getLayer("route")) map.removeLayer("route");
        if (map.getLayer("route-casing")) map.removeLayer("route-casing");
        if (map.getSource("route")) map.removeSource("route");
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    if (!rider) {
      riderMarker.current?.remove();
      riderMarker.current = null;
      interp.delete("rider");
      return;
    }
    interp.set("rider", rider.lng, rider.lat);
    if (!riderMarker.current) {
      riderMarker.current = new maplibregl.Marker({ element: riderEl({ busy: true, label: "Your rider" }) }).setLngLat([rider.lng, rider.lat]).addTo(map);
    }
    if (!fitted.current) {
      fitted.current = true;
      fitTo(map, [rider, pickup, dropoff], { padding: 70 });
    }
  }, [rider?.lat, rider?.lng, map]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    riderMarker.current?.getElement().style.setProperty("filter", stale ? "grayscale(1) opacity(.7)" : "none");
  }, [stale]);

  useEffect(() => {
    if (!rider) fitTo(map, [pickup, dropoff], { padding: 70 });
  }, [map]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

export function TrackingMap(props: { pickup: P; dropoff: P; rider: P | null; stage: string; stale: boolean; className?: string }) {
  return (
    <MapCanvas className={props.className} center={props.dropoff} zoom={13}>
      <Layer {...props} />
    </MapCanvas>
  );
}
