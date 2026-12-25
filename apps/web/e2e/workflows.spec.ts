import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";

const API = process.env.E2E_API_URL ?? "http://localhost:4100";
type Actor = { id: string; token: string };
type Role = "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";
type City = { riders: Actor[]; restaurants: Actor[]; customers: Actor[]; near: { lat: number; lng: number } };

async function send(path: string, token?: string, body?: object, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

/** Actors of their own, far from the demo riders and from each other's runs. */
async function city(size: { riders?: number; customers?: number }): Promise<City> {
  const near = { lat: 10 + Math.random() * 8, lng: 74 + Math.random() * 4 };
  return { ...(await send("/api/eval/actors", undefined, { riders: 0, customers: 1, restaurants: 1, near, rider_capacity: 2, radius_m: 500, ...size })), near };
}

async function signedIn(browser: Browser, role: Role, actor: Actor, path: string): Promise<Page> {
  const { user } = await send("/api/auth/me", actor.token);
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript((s) => localStorage.setItem("tomato.sessions.v1", JSON.stringify(s)), { [role]: { token: actor.token, user: { id: user.id, role, name: user.name }, expires_at: Date.now() + 3600_000 } });
  await page.goto(path);
  return page;
}

async function paidOrder(c: City, customer = c.customers[0]!): Promise<string> {
  const o = await send("/api/orders", customer.token, { restaurant_id: c.restaurants[0]!.id, delivery_location: { lat: c.near.lat + 0.01, lng: c.near.lng } }, { "idempotency-key": randomUUID() });
  await send("/api/payments/mock/checkout", customer.token, { order_id: o.id });
  return o.id;
}
async function readyOrder(c: City, customer?: Actor) {
  const id = await paidOrder(c, customer);
  for (const status of ["ACCEPTED", "READY"]) await send(`/api/orders/${id}/status`, c.restaurants[0]!.token, { status });
  return id;
}
const short = (id: string) => id.slice(0, 8);
const offerFor = (rider: Page, id: string) => rider.getByRole("alert", { name: `Incoming offer for order #${short(id)}` });

test("a customer asks support, cancels a paid order and finds it in the history; the kitchen's ticket goes", async ({ browser }) => {
  const c = await city({});
  const id = await paidOrder(c);
  const kitchen = await signedIn(browser, "RESTAURANT", c.restaurants[0]!, "/restaurant");
  const ticket = kitchen.getByRole("button", { name: `Cancel order ${short(id)}` });
  await expect(ticket).toBeVisible();

  const page = await signedIn(browser, "CUSTOMER", c.customers[0]!, `/customer/orders/${id}`);
  await page.getByRole("button", { name: "Help with this order" }).click();
  await page.getByText("Has my payment succeeded?").click();
  await expect(page.getByText(/Your payment of ₹[\d.]+ succeeded\./)).toBeVisible();

  await page.getByRole("button", { name: "Cancel order" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel order" }).click();
  await expect(page.getByRole("heading", { name: "Order cancelled" })).toBeVisible();
  await expect(page.getByText("Cancelled by customer").first()).toBeVisible();
  await expect(ticket).toBeHidden();
  expect(await send(`/api/orders/${id}`, c.customers[0]!.token)).toMatchObject({ status: "CANCELLED", payment_status: "REFUNDED" });

  await page.goto("/customer/orders");
  await expect(page.getByText(/Cancelled/).first()).toBeVisible();
});

test("the kitchen cancels an order and the customer is told at once", async ({ browser }) => {
  const c = await city({});
  const id = await paidOrder(c);
  const page = await signedIn(browser, "CUSTOMER", c.customers[0]!, `/customer/orders/${id}`);
  await expect(page.getByRole("heading", { name: "No arrival time yet" })).toBeVisible();
  const kitchen = await signedIn(browser, "RESTAURANT", c.restaurants[0]!, "/restaurant");
  await kitchen.getByRole("button", { name: `Cancel order ${short(id)}` }).click();
  await kitchen.getByRole("alertdialog").getByRole("button", { name: "Cancel order" }).click();
  await expect(page.getByRole("heading", { name: "Order cancelled" })).toBeVisible();
  await expect(page.getByText("Cancelled by restaurant").first()).toBeVisible();
});

test("a rider declines one offer, lets the next one run out, gets it again with a new countdown and goes offline", async ({ browser }) => {
  const c = await city({ riders: 1 });
  const rider = await signedIn(browser, "RIDER", c.riders[0]!, "/rider");
  await expect(rider.getByText(/Location sent/)).toBeVisible();

  const first = offerFor(rider, await readyOrder(c));
  await first.getByRole("button", { name: "Decline" }).click();
  await expect(rider.getByText("Offer declined").first()).toBeVisible();
  await expect(first).toBeHidden();
  await expect(rider.getByText("0 of 2 slots full", { exact: true })).toBeVisible();

  const second = offerFor(rider, await readyOrder(c));
  await expect(second).toBeVisible();
  await expect(rider.getByText("0 of 2 slots full, 1 held for an offer")).toBeVisible();
  const seconds = async () => Number(await second.locator(".figure").first().textContent({ timeout: 1000 }).catch(() => NaN));
  await expect.poll(seconds, { timeout: 33_000, intervals: [250] }).toBeLessThanOrEqual(2);
  await expect.poll(seconds, { timeout: 8_000, intervals: [250] }).toBeGreaterThan(20); // nobody else is near

  await rider.getByRole("switch", { name: "Go offline" }).click();
  await expect(rider.getByRole("heading", { name: "You're offline" })).toBeVisible();
  await expect(second).toBeHidden();
  expect(await send(`/api/riders/${c.riders[0]!.id}`, c.riders[0]!.token)).toMatchObject({ availability: "OFFLINE", online: false });
});

test("a customer sees that the trip is shared, and is not shown an arrival time for a rider who went silent", async ({ browser }) => {
  const c = await city({ riders: 1, customers: 2 });
  const rider = c.riders[0]!;
  const ids: string[] = [];
  for (const customer of c.customers) {
    const id = await readyOrder(c, customer);
    await send(`/api/riders/${rider.id}/location`, rider.token, c.near);
    let offer: { offer_id: string; order_id: string } | undefined;
    await expect.poll(async () => (offer = (await send(`/api/riders/${rider.id}/offers`, rider.token)).offers.find((o: { order_id: string }) => o.order_id === id))).toBeTruthy();
    await send(`/api/riders/${rider.id}/offers/${offer!.offer_id}/accept`, rider.token, {});
    ids.push(id);
  }
  await send(`/api/riders/${rider.id}/location`, rider.token, { lat: c.near.lat + 0.001, lng: c.near.lng });
  const page = await signedIn(browser, "CUSTOMER", c.customers[0]!, `/customer/orders/${ids[0]}`);
  await expect(page.getByText(/This trip is shared, so your rider may make another stop/)).toBeVisible();
  await expect(page.getByText("minutes to go")).toBeAttached();

  const riderPage = await signedIn(browser, "RIDER", rider, "/rider");
  await expect(riderPage.getByRole("heading", { name: "Your stops, two orders" })).toBeVisible();
  await riderPage.context().close(); // and nothing sends this rider's location any more

  await expect(page.getByText("The rider's position may be out of date")).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole("heading", { name: "No arrival time yet" })).toBeVisible({ timeout: 60_000 });
});

test("operations sees events that could not be published and sends them again", async ({ page }) => {
  const s = await send("/api/auth/login", undefined, { email: "admin@demo.tomato.live", password: "Tomato@123" });
  await page.addInitScript((x) => localStorage.setItem("tomato.sessions.v1", JSON.stringify(x)), { ADMIN: { token: s.access_token, user: s.user, expires_at: Date.now() + 600_000 } });
  // A real failed event needs a broken Redis; how the server handles one is covered in outbox-recovery.test.ts.
  let failed = 2;
  await page.route("**/api/ops/system", async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    await r.fulfill({ response: res, json: { ...body, outbox: { ...body.outbox, failed, held_back: failed * 3 } } });
  });
  await page.goto("/ops/system");
  await expect(page.getByText("2, holding back 6")).toBeVisible();
  const asked = page.waitForResponse((r) => r.url().endsWith("/api/ops/outbox/retry") && r.request().method() === "POST");
  failed = 0;
  await page.getByRole("button", { name: "Publish them again" }).click();
  expect((await asked).ok()).toBe(true);
  await expect(page.getByRole("button", { name: "Publish them again" })).toBeHidden();
});
