"use client";

import * as maplibregl from "maplibre-gl";
import type { Map as MlMap } from "maplibre-gl";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useMode, type Mode } from "@/lib/mode";
import { PITCH, reducedMotion, styleBasemap } from "./basemap";

export type P = { lat: number; lng: number };
export const BENGALURU: P = { lat: 12.9716, lng: 77.5946 };

/** OpenFreeMap vector basemaps (OpenStreetMap data): free, no API key. */
const STYLE_URL = { light: "https://tiles.openfreemap.org/styles/positron", dark: "https://tiles.openfreemap.org/styles/dark" };
export const MAP_FONT = ["Noto Sans Bold"];

let workerConfigured = false;
function configureWorker() {
  if (workerConfigured || typeof window === "undefined") return;
  maplibregl.setWorkerUrl(`${window.location.origin}/vendor/maplibre-gl-worker.mjs`);
  workerConfigured = true;
}

const MapCtx = createContext<MlMap | null>(null);
export const useMap = () => useContext(MapCtx);

type Props = { center?: P; zoom?: number; className?: string; tilted?: boolean; controls?: "bottom-left" | "bottom-right"; children?: ReactNode };

/** `className` must position the map (relative or absolute) and give it a size.
 * `tilted` shows the city at an angle with building depth, and lets people turn it.
 * The base map and its layers are rebuilt when the color mode changes. */
export function MapCanvas(props: Props) {
  const { mode } = useMode();
  return <MapInner key={mode} mode={mode} {...props} />;
}

function MapInner({ mode, center = BENGALURU, zoom = 12, className = "", tilted = false, controls = "bottom-right", children }: Props & { mode: Mode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<MlMap | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    configureWorker();
    const m = new maplibregl.Map({
      container: ref.current,
      style: STYLE_URL[mode],
      center: [center.lng, center.lat],
      zoom,
      attributionControl: false,
      pitch: tilted ? PITCH : 0,
      dragRotate: tilted,
      pitchWithRotate: tilted,
      fadeDuration: 0,
    });
    // The dark base style names a pattern that its icon sheet lacks; leave that fill plain.
    m.setMissingStyleImageResolver((id) => { if (!m.hasImage(id)) m.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) }); });
    if (!tilted) m.touchZoomRotate.disableRotation();
    m.addControl(new maplibregl.AttributionControl({ compact: true }), controls);
    m.addControl(new maplibregl.NavigationControl({ showCompass: tilted, visualizePitch: tilted }), controls);
    m.on("load", () => {
      styleBasemap(m, mode);
      // The credit line starts folded on small maps so it does not cover the route; one tap opens it.
      if (m.getContainer().clientWidth < 640) m.getContainer().querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      setMap(m);
    });
    const ro = new ResizeObserver(() => m.resize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      setMap(null);
      m.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={`isolate overflow-hidden bg-muted ${className}`}>
      <div ref={ref} className="size-full" />
      <MapCtx.Provider value={map}>{map && children}</MapCtx.Provider>
    </div>
  );
}

/**
 * Moves markers steadily from one real position to the next (pure presentation). `dur` is a little longer
 * than the 5 s between two pings, so a rider who keeps moving never seems to stop in between.
 */
export class Interpolator {
  private items = new Map<string, { from: [number, number]; to: [number, number]; t0: number; dur: number }>();
  set(id: string, lng: number, lat: number, dur = 5200) {
    const cur = this.get(id);
    this.items.set(id, { from: cur ?? [lng, lat], to: [lng, lat], t0: performance.now(), dur: cur ? dur : 0 });
  }
  delete(id: string) {
    this.items.delete(id);
  }
  has(id: string) {
    return this.items.has(id);
  }
  get(id: string, now = performance.now()): [number, number] | undefined {
    const it = this.items.get(id);
    if (!it) return undefined;
    const k = it.dur <= 0 ? 1 : Math.min(1, (now - it.t0) / it.dur);
    return [it.from[0] + (it.to[0] - it.from[0]) * k, it.from[1] + (it.to[1] - it.from[1]) * k];
  }
  moving(now = performance.now()) {
    for (const it of this.items.values()) if (now - it.t0 < it.dur) return true;
    return false;
  }
  /** Compass direction of the last move in degrees, or null for one that has not moved. */
  heading(id: string): number | null {
    const it = this.items.get(id);
    if (!it) return null;
    const dx = (it.to[0] - it.from[0]) * Math.cos((it.to[1] * Math.PI) / 180), dy = it.to[1] - it.from[1];
    return Math.hypot(dx, dy) < 2e-5 ? null : (Math.atan2(dx, dy) * 180) / Math.PI;
  }
  ids() {
    return [...this.items.keys()];
  }
}

export function fitTo(map: MlMap, points: Array<{ lat: number; lng: number } | null | undefined>, opts: { padding?: number | maplibregl.PaddingOptions; maxZoom?: number } = {}) {
  const pts = points.filter((p): p is { lat: number; lng: number } => !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!pts.length) return;
  const duration = reducedMotion() ? 0 : 900;
  if (pts.length === 1) {
    map.easeTo({ center: [pts[0]!.lng, pts[0]!.lat], zoom: Math.min(opts.maxZoom ?? 15, 15), duration });
    return;
  }
  const b = new maplibregl.LngLatBounds();
  for (const p of pts) b.extend([p.lng, p.lat]);
  const pitch = map.getPitch();
  const camera = map.cameraForBounds(b, { padding: opts.padding ?? 60, maxZoom: opts.maxZoom ?? 16, pitch, bearing: map.getBearing() });
  // On a tilted map the near edge spreads outwards, past what the bounds allow for: step back a little.
  if (camera) map.easeTo({ ...camera, zoom: (camera.zoom ?? map.getZoom()) - (pitch > 0 ? 0.35 : 0), pitch, duration });
}
