"use client";

import * as maplibregl from "maplibre-gl";
import type { Map as MlMap } from "maplibre-gl";
import { useTheme } from "next-themes";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export const BENGALURU = { lat: 12.9716, lng: 77.5946 };

/** OpenFreeMap vector basemaps (OpenStreetMap data) — free, no API key. */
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

export function MapCanvas(props: Parameters<typeof MapInner>[0]) {
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "dark" ? "dark" : "light";
  return <MapInner key={theme} theme={theme} {...props} />;
}

function MapInner({ theme = "light", center = BENGALURU, zoom = 12, className, children, interactive = true, onReady }: {
  center?: { lat: number; lng: number };
  zoom?: number;
  className?: string;
  children?: ReactNode;
  interactive?: boolean;
  onReady?: (m: MlMap) => void;
  theme?: "light" | "dark";
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<MlMap | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    configureWorker();
    const m = new maplibregl.Map({
      container: ref.current,
      style: STYLE_URL[theme],
      center: [center.lng, center.lat],
      zoom,
      attributionControl: { compact: true },
      interactive,
      dragRotate: false,
      pitchWithRotate: false,
      fadeDuration: 0,
    });
    m.touchZoomRotate.disableRotation();
    if (interactive) m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    m.on("load", () => {
      setMap(m);
      onReady?.(m);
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
    <div className={cn("relative overflow-hidden bg-muted", className)}>
      <div ref={ref} className="size-full" />
      <MapCtx.Provider value={map}>{map && children}</MapCtx.Provider>
    </div>
  );
}

/** Ease marker positions between real location pings (pure presentation). */
export class Interpolator {
  private items = new Map<string, { from: [number, number]; to: [number, number]; t0: number; dur: number }>();
  set(id: string, lng: number, lat: number, dur = 4800) {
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
    const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    return [it.from[0] + (it.to[0] - it.from[0]) * e, it.from[1] + (it.to[1] - it.from[1]) * e];
  }
  moving(now = performance.now()) {
    for (const it of this.items.values()) if (now - it.t0 < it.dur) return true;
    return false;
  }
  ids() {
    return [...this.items.keys()];
  }
}

export function fitTo(map: MlMap, points: Array<{ lat: number; lng: number } | null | undefined>, opts: { padding?: number; maxZoom?: number } = {}) {
  const pts = points.filter((p): p is { lat: number; lng: number } => !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!pts.length) return;
  if (pts.length === 1) {
    map.easeTo({ center: [pts[0]!.lng, pts[0]!.lat], zoom: Math.min(opts.maxZoom ?? 15, 15), duration: 600 });
    return;
  }
  const b = new maplibregl.LngLatBounds();
  for (const p of pts) b.extend([p.lng, p.lat]);
  map.fitBounds(b, { padding: opts.padding ?? 60, maxZoom: opts.maxZoom ?? 16, duration: 600 });
}
