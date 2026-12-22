/** DOM builders for map markers. MapLibre owns these elements, so they are plain HTML using theme tokens. */

const disc = (color: string, size: number, radius: string, glyph: string) =>
  `<div style="width:${size}px;height:${size}px;border-radius:${radius};background:${color};border:2px solid var(--color-on-dark);box-shadow:var(--shadow-low);display:flex;align-items:center;justify-content:center;color:var(--color-on-dark)">${glyph}</div>`;
const svg = (d: string) =>
  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

function element(label: string, html: string) {
  const el = document.createElement("div");
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", label);
  el.innerHTML = html;
  return el;
}

export function riderEl({ label = "Rider", busy = false, stale = false }: { label?: string; busy?: boolean; stale?: boolean } = {}) {
  const color = stale ? "var(--color-icon-gray)" : busy ? "var(--color-accent)" : "var(--color-success)";
  const pulse = stale ? "" : `<span class="map-pulse" style="position:absolute;inset:0;border-radius:999px;background:${color}"></span>`;
  return element(label, `<div style="position:relative">${pulse}<div style="position:relative">${disc(color, 30, "999px", svg('<circle cx="5.5" cy="17.5" r="3.5"/><circle cx="18.5" cy="17.5" r="3.5"/><path d="M15 6h2l3 7.5M5.5 17.5 9 10h6l3.5 7.5"/>'))}</div></div>`);
}

export const restaurantEl = (label = "Restaurant") =>
  element(label, disc("var(--color-on-light)", 30, "var(--radius-element)", svg('<path d="M17 21a1 1 0 0 0 1-1v-5.35c0-.457.316-.844.727-1.041a4 4 0 0 0-2.134-7.589 5 5 0 0 0-9.186 0 4 4 0 0 0-2.134 7.588c.411.198.727.585.727 1.041V20a1 1 0 0 0 1 1Z"/><path d="M6 17h12"/>')));

export const homeEl = (label = "Delivery address") =>
  element(label, `<svg width="30" height="38" viewBox="0 0 30 38" style="display:block"><path d="M15 37s13-12.4 13-22A13 13 0 0 0 2 15c0 9.6 13 22 13 22Z" fill="var(--color-accent)" stroke="var(--color-on-dark)" stroke-width="2"/><circle cx="15" cy="15" r="5" fill="var(--color-on-dark)"/></svg>`);
