// Captures README screenshots from the REAL running app (no mocked data):
// a demo customer orders and pays (signed mock webhook), the kitchen accepts and marks ready,
// a demo rider receives the real dispatch offer and drives; then a live simulation populates ops.
// Usage (API :4100 and web :3200 running): node e2e/capture-screenshots.mjs
import { chromium } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";

const API = process.env.API_URL ?? "http://localhost:4100";
const WEB = process.env.WEB_URL ?? "http://localhost:3200";
const OUT = new URL("../../../docs/screenshots/", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const PASSWORD = "Tomato@123"; // local demo accounts only

const api = async (path, { token, body, method } = {}) => {
  const r = await fetch(API + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(path === "/api/orders" && body ? { "idempotency-key": randomUUID() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${JSON.stringify(data)}`);
  return data;
};
const login = async (email) => {
  const r = await api("/api/auth/login", { body: { email, password: PASSWORD } });
  return { token: r.access_token, user: r.user };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] }); // hardware GL: software WebGL stalls on the busy ops map
async function pageAs(role, acct, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: "light" });
  const session = { token: acct.token, user: { id: acct.user.id, role, name: acct.user.name }, expires_at: Date.now() + 3600_000 };
  await ctx.addInitScript((s) => { localStorage.setItem("tomato.sessions.v1", JSON.stringify(s)); }, { [role]: session });
  await ctx.addCookies([{ name: "tl_mode", value: "light", url: WEB }]);
  const page = await ctx.newPage();
  // Track base-map tile traffic so screenshots wait for a fully drawn map instead of a guessed delay.
  page.tiles = { inflight: 0, loaded: 0, lastChange: Date.now() };
  const isTile = (r) => /openfreemap|\.pbf|\/tiles\//.test(r.url());
  page.on("request", (r) => { if (isTile(r)) { page.tiles.inflight++; page.tiles.lastChange = Date.now(); } });
  const done = (r) => { if (isTile(r)) { page.tiles.inflight--; page.tiles.loaded++; page.tiles.lastChange = Date.now(); } };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return page;
}
async function mapSettled(page, timeoutMs = 60_000) {
  if (!(await page.locator(".maplibregl-canvas").count())) return;
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const t = page.tiles;
    if (t.loaded > 0 && t.inflight <= 0 && Date.now() - t.lastChange > 2500) return;
    await sleep(250);
  }
  console.warn("map tiles did not settle in time");
}
const shot = async (page, name) => { await mapSettled(page); await sleep(1500); await page.screenshot({ path: OUT + name, timeout: 90_000 }); console.log("saved", name); };
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const [admin, asha, biryani, ravi] = await Promise.all(["admin", "asha", "biryani", "ravi"].map((n) => login(`${n}@demo.tomato.live`)));
let orderId;
const extraIds = [];
const ONLY_OPS = process.env.ONLY === "ops"; // recapture just the operations screens
const ONLY_ORDER = process.env.ONLY === "order"; // recapture just the rider, customer and kitchen screens
try {
  if (!ONLY_OPS) {
  // Start Ravi 1.6 km from the kitchen, wherever the previous run left them.
  await api(`/api/riders/${ravi.user.id}/location`, { token: ravi.token, body: { lat: 12.9632, lng: 77.6296 } });
  // 1) Rider online in the phone app (real location pings from the page).
  const rider = await pageAs("RIDER", ravi, PHONE);
  await rider.goto(WEB + "/rider");
  const toggle = rider.getByRole("switch", { name: /Go online|Go offline/ });
  await rider.waitForFunction(() => document.querySelector("[role=switch]:not(:disabled):not([aria-disabled=true])"));
  if (!(await toggle.isChecked())) await toggle.click();
  await rider.getByText(/Location sent/).waitFor({ timeout: 30_000 });

  // 2) Real order: Asha -> Indiranagar Biryani, paid through the signed mock webhook.
  const rest = (await api("/api/restaurants", { token: asha.token })).restaurants.find((r) => /Biryani/.test(r.name));
  const menu = (await api(`/api/restaurants/${rest.id}`)).menu;
  const order = await api("/api/orders", { token: asha.token, body: { restaurant_id: rest.id, items: [{ menu_item_id: menu[0].id, quantity: 1 }, { menu_item_id: menu[1].id, quantity: 2 }] } });
  orderId = order.id;
  await api("/api/payments/mock/checkout", { token: asha.token, body: { order_id: orderId } });
  await api(`/api/orders/${orderId}/status`, { token: biryani.token, body: { status: "ACCEPTED" } });
  await api(`/api/orders/${orderId}/status`, { token: biryani.token, body: { status: "READY" } });

  // 3) The dispatch worker offers it to the nearest rider: Ravi sees the countdown.
  const offer = rider.getByRole("alert", { name: `Incoming offer for order #${orderId.slice(0, 8)}` });
  await offer.waitFor({ timeout: 60_000 });
  // Hand back offers for other waiting orders, as a rider would, so the picture shows one order.
  for (const o of (await api(`/api/riders/${ravi.user.id}/offers`, { token: ravi.token })).offers)
    if (o.order_id !== orderId) await api(`/api/riders/${ravi.user.id}/offers/${o.offer_id}/reject`, { token: ravi.token, method: "POST", body: {} }).catch(() => {});
  await sleep(2500);
  await shot(rider, "rider-offer.png");
  await offer.getByRole("button", { name: /^Accept/ }).click();
  await rider.getByRole("button", { name: "Picked up" }).waitFor();
  await rider.evaluate(() => { for (const e of [document.scrollingElement, ...document.querySelectorAll("*")]) if (e && e.scrollTop > 0) e.scrollTop = 0; });
  await sleep(4000);
  await shot(rider, "rider-route.png");

  // 4) Customer tracking (desktop + phone) and the kitchen board, while the rider moves.
  const cust = await pageAs("CUSTOMER", asha, DESKTOP);
  await cust.goto(`${WEB}/customer/orders/${orderId}`);
  await cust.getByText(/Rider is heading to the restaurant|Rider is on the way/).waitFor({ timeout: 30_000 });
  await sleep(6000);
  await shot(cust, "customer-tracking.png");
  const custPhone = await pageAs("CUSTOMER", asha, PHONE);
  await custPhone.goto(`${WEB}/customer/orders/${orderId}`);
  await custPhone.getByText(/Rider is heading to the restaurant|Rider is on the way/).waitFor({ timeout: 30_000 });
  await sleep(5000);
  await shot(custPhone, "customer-tracking-mobile.png");
  // A kitchen at work has more than one ticket: three more real orders, cancelled again below.
  for (const [i, qty] of [[2, 1], [3, 2], [4, 1]]) {
    const o = await api("/api/orders", { token: asha.token, body: { restaurant_id: rest.id, items: [{ menu_item_id: menu[i % menu.length].id, quantity: qty }] } });
    extraIds.push(o.id);
    await api("/api/payments/mock/checkout", { token: asha.token, body: { order_id: o.id } });
  }
  await api(`/api/orders/${extraIds[0]}/status`, { token: biryani.token, body: { status: "ACCEPTED" } });
  const kitchen = await pageAs("RESTAURANT", biryani, DESKTOP);
  await kitchen.goto(WEB + "/restaurant");
  await kitchen.getByText(`#${orderId.slice(0, 8)}`).first().waitFor({ timeout: 20_000 });
  await sleep(2000);
  await shot(kitchen, "kitchen.png");
  await cust.goto(WEB + "/");
  await sleep(2000);
  await shot(cust, "home.png");
  await cust.goto(WEB + "/customer");
  await cust.getByRole("heading", { name: rest.name }).first().waitFor();
  await shot(cust, "customer-home.png");
  await cust.goto(`${WEB}/customer/r/${rest.id}`);
  await cust.getByRole("button", { name: "Add" }).first().click();
  await cust.getByRole("button", { name: "Add" }).first().click();
  await shot(cust, "customer-menu.png");

  }
  if (!ONLY_ORDER) {
  // 5) Live simulation for the ops screens.
  for (const ctx of browser.contexts()) await ctx.close(); // idle map pages would slow the machine the simulation runs on
  // Reuse a simulation that is already running; otherwise start one and let it build up load.
  const run = await api("/api/sim/runs", { token: admin.token, body: { preset: "standard" } })
    .catch((e) => { const m = /"run_id":"([^"]+)"/.exec(String(e)); if (!m) throw e; return { id: m[1], reused: true }; });
  if (!run.reused) await sleep(75_000);
  const ops = await pageAs("ADMIN", admin, DESKTOP);
  await ops.goto(WEB + "/ops");
  await sleep(6000); // let the polled snapshot and rider interpolation populate the layers
  await shot(ops, "ops-command-center.png");
  await ops.goto(WEB + "/ops/sim");
  await sleep(6000);
  await shot(ops, "simulation-lab.png");
  await ops.goto(WEB + "/ops/system");
  await sleep(5000);
  await shot(ops, "system-health.png");
  console.log("simulation run", run.id, "keeps running; it cleans up after itself when it ends");
  }
} finally {
  for (const id of extraIds) await api(`/api/orders/${id}/status`, { token: biryani.token, body: { status: "CANCELLED", reason: "screenshot" } }).catch((e) => console.warn(String(e)));
  // Finish the demo order for real (pickup, delivery) and take the demo rider offline.
  if (orderId) {
    for (const status of ["PICKED_UP", "DELIVERED"]) await api(`/api/orders/${orderId}/status`, { token: ravi.token, body: { status } }).catch((e) => console.warn(String(e)));
  }
  await api(`/api/riders/${ravi.user.id}/availability`, { token: ravi.token, body: { online: false } }).catch(() => {});
  await browser.close();
}
