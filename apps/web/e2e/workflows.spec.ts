import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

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

// The tests share one browser. Pages left open would go on drawing their maps and slow the later tests down.
const opened: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.close()));
});

async function signedIn(browser: Browser, role: Role, actor: Actor, path: string, { map = true } = {}): Promise<Page> {
  const { user } = await send("/api/auth/me", actor.token);
  const context = await browser.newContext();
  opened.push(context);
  const page = await context.newPage();
  if (!map) await page.route("https://tiles.openfreemap.org/**", (r) => r.abort());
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

test("the rider keeps moving when the rider app is in a background tab or left for the customer's page", async ({ browser }) => {
  const c = await city({ riders: 1 });
  const rider = c.riders[0]!, customer = c.customers[0]!;
  const id = await readyOrder(c);
  await send(`/api/riders/${rider.id}/location`, rider.token, c.near);
  let offer: { offer_id: string } | undefined;
  await expect.poll(async () => (offer = (await send(`/api/riders/${rider.id}/offers`, rider.token)).offers[0])).toBeTruthy();
  await send(`/api/riders/${rider.id}/offers/${offer!.offer_id}/accept`, rider.token, {});
  await send(`/api/orders/${id}/status`, rider.token, { status: "PICKED_UP" }); // 1.1 km to go: about 3 minutes

  /** Where the server has the rider, as the customer's page gets it. */
  const at = async () => (await send(`/api/riders/${rider.id}`, rider.token)).location as { lat: number; last_seen: string };
  const movesOn = async () => {
    const before = await at();
    await expect.poll(async () => (await at()).lat - before.lat, { timeout: 20_000 }).toBeGreaterThan(0.0002); // north, over 20 m
  };
  const app = await signedIn(browser, "RIDER", rider, "/rider");
  await expect(app.getByText(/Location sent/)).toBeVisible();
  await movesOn();

  // The same browser, as when one person tries both sides: the customer's page in front, the rider's tab behind it.
  const { user } = await send("/api/auth/me", customer.token);
  const page = await app.context().newPage();
  await page.addInitScript((s) => localStorage.setItem("tomato.sessions.v1", JSON.stringify(s)), {
    RIDER: { token: rider.token, user: { id: rider.id, role: "RIDER", name: "Rider" }, expires_at: Date.now() + 3600_000 },
    CUSTOMER: { token: customer.token, user: { id: user.id, role: "CUSTOMER", name: user.name }, expires_at: Date.now() + 3600_000 },
  });
  await page.goto(`/customer/orders/${id}`);
  await expect(page.getByText("minutes to go")).toBeAttached();
  await page.bringToFront();
  await movesOn();

  await app.close(); // the rider's tab is gone; the page that is still open carries on
  await movesOn();
  await expect(page.getByText("The rider's position may be out of date")).toBeHidden();
});

test("a rider who switches to the device's own location, far from the simulated one, is still heard", async ({ browser }) => {
  const c = await city({ riders: 1 });
  const rider = c.riders[0]!, here = { lat: c.near.lat + 0.2, lng: c.near.lng }; // 22 km away
  await send(`/api/riders/${rider.id}/location`, rider.token, c.near);
  const page = await signedIn(browser, "RIDER", rider, "/rider");
  await expect(page.getByText(/Location sent/)).toBeVisible();
  await page.context().grantPermissions(["geolocation"]);
  await page.context().setGeolocation({ latitude: here.lat, longitude: here.lng });
  await page.getByText("This device").click();
  await expect.poll(async () => (await send(`/api/riders/${rider.id}`, rider.token)).location.lat, { timeout: 12_000 }).toBeCloseTo(here.lat, 4);
});

test("the support chat stays inside its box and answers who it is", async ({ browser }) => {
  const c = await city({});
  const id = await paidOrder(c);
  const page = await signedIn(browser, "CUSTOMER", c.customers[0]!, `/customer/orders/${id}`);
  await page.getByRole("button", { name: "Help with this order" }).click();
  await page.getByText("Where is my order?").click();
  const box = page.getByRole("textbox", { name: "Message input" });
  for (const [q, a] of [["who are you?", /support assistant/], ["tell me a joke", /only help with/], ["can I talk to a human", /can't connect you/]] as const) {
    await box.fill(q);
    await box.press("Enter");
    await expect(page.getByText(a).last()).toBeVisible();
  }
  const field = (await box.boundingBox())!, cancel = (await page.getByRole("button", { name: "Cancel order" }).boundingBox())!;
  expect(field.y + field.height).toBeLessThanOrEqual(cancel.y);
  await page.getByRole("button", { name: "Cancel order" }).click(); // nothing lies over it
  await expect(page.getByRole("alertdialog")).toBeVisible();
});

test("a demo admin with a password of its own is asked for it", async ({ page }) => {
  // What a public server does: the published password is refused for the admin.
  await page.route("**/api/auth/login", async (r) => {
    const { password } = r.request().postDataJSON();
    if (password !== "Tomato@123") return r.continue();
    await r.fulfill({ status: 401, json: { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect.", request_id: "x", details: {} } }, headers: { "access-control-allow-origin": new URL(page.url()).origin, "access-control-allow-credentials": "true" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /Operations/ }).first().click();
  await expect(page).toHaveURL(/\/ops/);
  await expect(page.getByText(/This site has its own password for this account/)).toBeVisible();
  await expect(page.getByLabel(/Password/).first()).toHaveValue("");
});

test("a rider who has arrived and whom nobody looks after stops reporting, and starts again on the rider page", async ({ browser }) => {
  const c = await city({ riders: 1 });
  const rider = c.riders[0]!;
  const id = await readyOrder(c);
  await send(`/api/riders/${rider.id}/location`, rider.token, c.near);
  let offer: { offer_id: string } | undefined;
  await expect.poll(async () => (offer = (await send(`/api/riders/${rider.id}/offers`, rider.token)).offers[0])).toBeTruthy();
  await send(`/api/riders/${rider.id}/offers/${offer!.offer_id}/accept`, rider.token, {});
  await send(`/api/orders/${id}/status`, rider.token, { status: "PICKED_UP" });

  const seen = async () => (await send(`/api/riders/${rider.id}`, rider.token)).location.last_seen as string;
  const reports = async () => {
    const before = await seen();
    return expect.poll(seen, { timeout: 12_000 }).not.toBe(before);
  };
  // Without the map: a moved clock also drives its drawing, and that can freeze the page where there is no graphics card.
  const page = await signedIn(browser, "RIDER", rider, "/rider", { map: false });
  await expect(page.getByText(/Location sent/)).toBeVisible();
  await page.clock.install(); // only this page's clock is moved on; the server's is not
  await page.goto("/rider");
  await expect(page.getByText(/Location sent/)).toBeVisible();
  await page.getByRole("link", { name: "Tomato Live" }).or(page.getByRole("banner").getByRole("link")).first().click();
  await expect(page).toHaveURL(/\/$/);
  await reports(); // off the rider page, and still riding
  await page.clock.fastForward(6 * 60_000); // rides all the way
  await reports(); // just arrived
  await page.clock.fastForward(6 * 60_000);
  await page.waitForTimeout(6_000);
  const last = await seen();
  await page.waitForTimeout(8_000);
  expect(await seen()).toBe(last);
  await page.goBack();
  await reports();
});
