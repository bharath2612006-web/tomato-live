/** DOM builders for custom HTML markers (kept tiny: no React per marker). */

export function riderEl(opts: { label?: string; busy?: boolean; stale?: boolean } = {}) {
  const el = document.createElement("div");
  el.className = "tomato-rider";
  el.setAttribute("aria-label", opts.label ?? "Rider");
  const color = opts.stale ? "#a1a1aa" : opts.busy ? "#d7322d" : "#15803d";
  el.innerHTML = `
    <div style="position:relative;width:34px;height:34px">
      ${opts.stale ? "" : `<span class="pulse-ring" style="position:absolute;inset:4px;border-radius:999px;background:${color};opacity:.35"></span>`}
      <div style="position:absolute;inset:5px;border-radius:999px;background:${color};border:2.5px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="18.5" cy="17.5" r="3.5"/><path d="M15 6h2l3 7.5M5.5 17.5 9 10h6l3.5 7.5"/></svg>
      </div>
    </div>`;
  return el;
}

export function restaurantEl(name?: string) {
  const el = document.createElement("div");
  el.setAttribute("aria-label", name ?? "Restaurant");
  el.innerHTML = `
    <div style="width:30px;height:30px;border-radius:9px;background:#18181b;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21a1 1 0 0 0 1-1v-5.35c0-.457.316-.844.727-1.041a4 4 0 0 0-2.134-7.589 5 5 0 0 0-9.186 0 4 4 0 0 0-2.134 7.588c.411.198.727.585.727 1.041V20a1 1 0 0 0 1 1Z"/><path d="M6 17h12"/></svg>
    </div>`;
  return el;
}

export function homeEl(label = "Delivery address") {
  const el = document.createElement("div");
  el.setAttribute("aria-label", label);
  el.innerHTML = `
    <div style="transform:translateY(-14px)">
      <svg width="30" height="38" viewBox="0 0 30 38"><path d="M15 37s13-12.4 13-22A13 13 0 0 0 2 15c0 9.6 13 22 13 22Z" fill="#d7322d" stroke="#fff" stroke-width="2"/><circle cx="15" cy="15" r="5" fill="#fff"/></svg>
    </div>`;
  return el;
}
