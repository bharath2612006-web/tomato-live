"use client";

import * as maplibregl from "maplibre-gl";
import { useEffect, useRef } from "react";
import { Interpolator, MapCanvas, fitTo, useMap, type P } from "@/components/map/map-canvas";
import { homeEl, restaurantEl, riderEl } from "@/components/map/markers";
import { addRouteLayers, ahead, lngLat, removeRouteLayers, setLines, type Route } from "@/components/map/route";
import { mapColors } from "@/lib/css-color";

type Props = { pickup: P; dropoff: P; rider: P | null; route: Route | null; stale: boolean };

function Layer({ pickup, dropoff, rider, route, stale }: Props) {
  const map = useMap()!;
  const interp = useRef(new Interpolator()).current;
  const marker = useRef<maplibregl.Marker | null>(null);
  const live = useRef({ route, dirty: true });

  useEffect(() => {
    live.current = { route, dirty: true };
  }, [route, rider]);

  useEffect(() => {
    const kitchen = new maplibregl.Marker({ element: restaurantEl() }).setLngLat(lngLat(pickup)).addTo(map);
    const home = new maplibregl.Marker({ element: homeEl(), anchor: "bottom" }).setLngLat(lngLat(dropoff)).addTo(map);
    addRouteLayers(map, "route", mapColors());
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (!live.current.dirty && !interp.moving()) return;
      const at = interp.get("rider");
      if (at) marker.current?.setLngLat(at);
      live.current.dirty = false;
      const r = live.current.route;
      setLines(map, "route", r ? [{ coordinates: at ? ahead(r.coordinates, at) : r.coordinates, estimated: r.basis !== "road_route" }] : []);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      for (const m of [kitchen, home, marker.current]) m?.remove();
      marker.current = null;
      removeRouteLayers(map, "route");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    if (!rider) {
      marker.current?.remove();
      marker.current = null;
      interp.delete("rider");
      return;
    }
    interp.set("rider", rider.lng, rider.lat);
    marker.current ??= new maplibregl.Marker({ element: riderEl({ busy: true, label: "Your rider" }) }).setLngLat(lngLat(rider)).addTo(map);
  }, [rider?.lat, rider?.lng, !rider, map]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show the whole trip when the rider or the first route appears; after that the view belongs to the customer.
  useEffect(() => {
    fitTo(map, [rider, pickup, dropoff, ...(route?.coordinates ?? []).map(([lng, lat]) => ({ lat, lng }))], { padding: 70 });
  }, [!rider, !route, map]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    marker.current?.getElement().style.setProperty("filter", stale ? "grayscale(1) opacity(.7)" : "none");
  }, [stale, !rider]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

export function TrackingMap({ className, ...props }: Props & { className?: string }) {
  return (
    <MapCanvas className={className} center={props.dropoff} zoom={13}>
      <Layer {...props} />
    </MapCanvas>
  );
}
