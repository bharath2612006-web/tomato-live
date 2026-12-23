/** DOM builders for map markers. MapLibre owns these elements, so they are plain HTML using theme tokens. */

const svg = (d: string, size = 18) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function element(label: string, html: string) {
  const el = document.createElement("div");
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", label);
  el.innerHTML = html;
  return el;
}

const BIKE = '<circle cx="18.5" cy="17.5" r="3.5"/><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="15" cy="5" r="1"/><path d="M12 17.5V14l-3-3 4-3 2 3h2"/>';

/** A rider: a disc with a pointer in the direction of travel (see `turn`). */
export function riderEl({ label = "Rider", busy = false, stale = false }: { label?: string; busy?: boolean; stale?: boolean } = {}) {
  const color = stale ? "var(--color-icon-gray)" : busy ? "var(--color-accent)" : "var(--color-success)";
  const el = element(label, `<div style="position:relative;width:42px;height:42px">
    ${stale ? "" : `<span class="map-pulse" style="background:${color}"></span>`}
    <span class="map-heading" data-pointer hidden><svg width="42" height="42" viewBox="0 0 42 42" style="overflow:visible;display:block"><path d="M21-9 29 4H13Z" fill="${color}" stroke="var(--color-on-dark)" stroke-width="2.5" stroke-linejoin="round"/></svg></span>
    <span style="position:absolute;inset:0;border-radius:999px;background:${color};border:3px solid var(--color-on-dark);box-shadow:var(--shadow-med);display:flex;align-items:center;justify-content:center;color:var(--color-on-dark)">${svg(BIKE, 23)}</span>
  </div>`);
  return el;
}

/** Points a rider marker along `degrees` (0 is up on the screen), taking the short way round. */
export function turn(el: HTMLElement, degrees: number) {
  const pointer = el.querySelector<HTMLElement>("[data-pointer]");
  if (!pointer) return;
  const now = Number(pointer.dataset.at ?? degrees);
  const next = now + ((((degrees - now) % 360) + 540) % 360) - 180;
  pointer.hidden = false;
  pointer.dataset.at = String(next);
  pointer.style.setProperty("--heading", `${next}deg`);
}

const PIN = "M20 50S38 33 38 19A18 18 0 0 0 2 19C2 33 20 50 20 50Z";
const pin = (fill: string, inner: string) =>
  `<div class="map-drop" style="position:relative;width:40px;height:52px;filter:drop-shadow(0 6px 5px rgb(0 0 0/.28))">
    <svg width="40" height="52" viewBox="0 0 40 52" style="display:block"><path d="${PIN}" fill="${fill}" stroke="var(--color-on-dark)" stroke-width="2.5"/></svg>
    <span style="position:absolute;left:0;right:0;top:9px;display:flex;justify-content:center;color:var(--color-on-dark)">${inner}</span>
  </div>`;

/** Pins stand on their point: use `anchor: "bottom"`. */
export const restaurantEl = (label = "Restaurant") =>
  element(label, pin("var(--tl-leaf)", svg('<path d="M4 3v7a3 3 0 0 0 6 0V3M7 3v18M19 21V3c-3 1-5 4-5 8v2h5"/>', 20)));
export const homeEl = (label = "Delivery address") =>
  element(label, pin("var(--color-accent)", svg('<path d="m3 11 9-8 9 8M5.5 9.5V20h13V9.5"/>', 20)));

/** A photo of the food standing on the map, with the restaurant's name. */
export function photoEl(name: string, photo: string) {
  return element(name, `<div class="map-drop" style="display:flex;flex-direction:column;align-items:center;filter:drop-shadow(0 8px 7px rgb(0 0 0/.3))">
    <span style="width:64px;height:64px;border-radius:999px;border:3px solid var(--color-on-dark);background:var(--tl-leaf) center/cover url('${photo}')"></span>
    <span class="map-name" style="margin-top:-10px;max-width:190px;padding:3px 9px 1px;border-radius:5px;background:var(--tl-leaf);color:var(--color-on-dark);font-size:13px;font-family:var(--font-family-body);font-weight:700;font-stretch:84%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escape(name)}</span>
    <span style="width:0;height:0;border:6px solid transparent;border-top-color:var(--tl-leaf);border-bottom:0"></span>
  </div>`);
}

/** Map image of a rider: a disc, with a pointer when the direction is known. Returns pixels for `map.addImage`. */
export function riderImage(fill: string, ring: string, pointing: boolean, scale = 2): ImageData {
  const size = 34 * scale;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d")!;
  g.scale(scale, scale);
  g.fillStyle = fill;
  g.strokeStyle = ring;
  g.lineWidth = 2.5;
  g.lineJoin = "round";
  g.beginPath();
  if (pointing) {
    g.moveTo(17, 2);
    g.lineTo(24.2, 12.6);
    g.arc(17, 18, 9, -0.64, Math.PI + 0.64);
    g.closePath();
  } else g.arc(17, 18, 8, 0, Math.PI * 2);
  g.stroke();
  g.fill();
  return g.getImageData(0, 0, size, size);
}

/** A ring that spreads once from where something just happened. */
export function rippleEl(color: string) {
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true");
  el.style.pointerEvents = "none";
  el.innerHTML = `<span class="map-ripple" style="color:${color}"></span>`;
  return el;
}
