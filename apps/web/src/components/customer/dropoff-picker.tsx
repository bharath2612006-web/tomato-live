"use client";

import * as maplibregl from "maplibre-gl";
import { useEffect, useRef } from "react";
import { MapCanvas, fitTo, useMap, type P } from "@/components/map/map-canvas";
import { homeEl, restaurantEl } from "@/components/map/markers";

function Pins({ restaurant, value, onChange }: { restaurant: P; value: P; onChange: (p: P) => void }) {
  const map = useMap()!;
  const home = useRef<maplibregl.Marker | null>(null);
  const cb = useRef(onChange);
  cb.current = onChange;

  useEffect(() => {
    const r = new maplibregl.Marker({ element: restaurantEl("Restaurant"), anchor: "bottom" }).setLngLat([restaurant.lng, restaurant.lat]).addTo(map);
    const h = new maplibregl.Marker({ element: homeEl(), anchor: "bottom", draggable: true }).setLngLat([value.lng, value.lat]).addTo(map);
    h.on("dragend", () => {
      const ll = h.getLngLat();
      cb.current({ lat: ll.lat, lng: ll.lng });
    });
    home.current = h;
    const click = (e: maplibregl.MapMouseEvent) => cb.current({ lat: e.lngLat.lat, lng: e.lngLat.lng });
    map.on("click", click);
    fitTo(map, [restaurant, value], { padding: 50, maxZoom: 15 });
    return () => {
      map.off("click", click);
      r.remove();
      h.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, restaurant.lat, restaurant.lng]);

  useEffect(() => {
    home.current?.setLngLat([value.lng, value.lat]);
  }, [value.lat, value.lng]);
  return null;
}

export function DropoffPicker(props: { restaurant: P; value: P; onChange: (p: P) => void }) {
  return (
    <MapCanvas className="relative h-48 rounded-md border border-border" center={props.value} zoom={13}>
      <Pins {...props} />
    </MapCanvas>
  );
}
