import type { Map as MlMap } from "maplibre-gl";
import type { Mode } from "@/lib/mode";

/** Tomato Live's own colours for the OpenFreeMap base style, plus building depth. Data and labels are unchanged. */
const PALETTE = {
  light: { land: "#e4ebe5", block: "#dde6df", park: "#bcd8c0", wood: "#a9cbb0", water: "#9cc5cb", building: "#d3ddd6", wall: "#c6d3ca", road: "#ffffff", minor: "#f6f9f6", casing: "#c2cfc6", rail: "#b9c6bd", label: "#3d5247", water_label: "#2f6670", halo: "#eef3ef" },
  dark: { land: "#0c1b15", block: "#0f2019", park: "#12342a", wood: "#12372a", water: "#0a2b33", building: "#173025", wall: "#1d3a2d", road: "#2f5344", minor: "#1d3a2e", casing: "#0a1812", rail: "#24443a", label: "#9db5a8", water_label: "#5f9aa6", halo: "#0b1913" },
};

export const PITCH = 48;
export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function styleBasemap(map: MlMap, mode: Mode) {
  const c = PALETTE[mode];
  const set = (id: string, prop: string, value: unknown) => map.setPaintProperty(id, prop as any, value as any);
  let firstLabel: string | undefined;
  for (const layer of map.getStyle().layers) {
    const { id, type } = layer;
    const source = "source-layer" in layer ? layer["source-layer"] : undefined;
    if (type === "background") set(id, "background-color", c.land);
    else if (type === "fill") {
      if (source === "water") set(id, "fill-color", c.water);
      else if (source === "park") set(id, "fill-color", c.park);
      else if (source === "landcover") set(id, "fill-color", c.wood);
      else if (source === "landuse") set(id, "fill-color", c.block);
      else if (source === "building") map.setLayoutProperty(id, "visibility", "none");
    } else if (type === "line") {
      if (source === "waterway") set(id, "line-color", c.water);
      else if (source === "transportation") {
        const color = /rail/.test(id) ? c.rail : /casing/.test(id) ? c.casing : /major|motorway/.test(id) ? c.road : c.minor;
        set(id, "line-color", color);
      }
    } else if (type === "symbol") {
      firstLabel ??= id;
      set(id, "text-color", source === "water_name" || source === "waterway" ? c.water_label : c.label);
      set(id, "text-halo-color", c.halo);
    }
  }
  map.addLayer({
    id: "buildings-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 13,
    paint: {
      "fill-extrusion-color": ["interpolate", ["linear"], ["coalesce", ["get", "render_height"], 6], 0, c.building, 40, c.wall],
      "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 13, 0, 14.5, ["coalesce", ["get", "render_height"], 6]],
      "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
      "fill-extrusion-opacity": 0.85,
    },
  }, firstLabel);
}
