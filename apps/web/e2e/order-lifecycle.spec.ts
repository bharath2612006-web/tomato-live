import { expect, test, type Browser, type Page } from "@playwright/test";

const API = process.env.E2E_API_URL ?? "http://localhost:4100";
type Actor = { id: string; token: string };
type Role = "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";

async function json(path: string, init: RequestInit = {}) {
  const res = await fetch(API + path, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const body = await res.json();
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${JSON.stringify(body)}`);
  return body;
}

/** Opens a page already signed in as `actor` (same localStorage shape the app's login writes). */
async function signedIn(browser: Browser, role: Role, actor: Actor): Promise<Page> {
  const me = await json("/api/auth/me", { headers: { authorization: `Bearer ${actor.token}` } });
  const ctx = await browser.newContext();
  const session = { token: actor.token, user: { id: me.user.id, role, name: me.user.name }, expires_at: Date.now() + 3600_000 };
  await ctx.addInitScript((s) => localStorage.setItem("tomato.sessions.v1", JSON.stringify(s)), { [role]: session });
  return ctx.newPage();
}

test("customer orders and pays, kitchen prepares, rider delivers, everyone sees it live", async ({ browser }) => {
  // Isolated actors well away from the seeded demo riders (Bellandur, east Bengaluru).
  const actors = await json("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9260, lng: 77.6762 }, rider_capacity: 2 }),
  });
  const [customer, restaurant, rider] = [actors.customers[0], actors.restaurants[0], actors.riders[0]];

  const cust = await signedIn(browser, "CUSTOMER", customer);
  const kitchen = await signedIn(browser, "RESTAURANT", restaurant);
  const riderPage = await signedIn(browser, "RIDER", rider);
  const contexts = [cust, kitchen, riderPage].map((p) => p.context());

  try {
  // 1. Customer builds a cart and places + pays (mock provider -> signed webhook).
  await cust.goto(`/customer/r/${restaurant.id}`);
  await cust.getByRole("button", { name: "Add" }).first().click();
  await cust.getByRole("button", { name: /Place order & pay/ }).click();
  await cust.waitForURL(/\/customer\/orders\/[0-9a-f-]{36}/);
  const orderId = cust.url().split("/").pop()!;
  const orderJson = () => json(`/api/orders/${orderId}`, { headers: { authorization: `Bearer ${customer.token}` } });
  await expect.poll(async () => (await orderJson()).payment_status, { timeout: 15_000 }).toBe("PAID");

  // 2. Rider goes online (sends real location pings).
  await riderPage.goto("/rider");
  // Eval riders start ONLINE; only toggle if the page (after loading) says offline.
  const toggle = riderPage.getByRole("switch", { name: /Go (online|offline)/ });
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeEnabled();
  if (!(await toggle.isChecked())) await toggle.click();
  await expect(riderPage.getByText(/Location sent/)).toBeVisible();

  // 3. Kitchen sees the paid order arrive in real time, accepts, marks ready.
  await kitchen.goto("/restaurant");
  await kitchen.getByRole("button", { name: "Accept", exact: true }).click();
  await kitchen.getByRole("button", { name: "Mark ready" }).click();

  // 4. The async dispatch worker offers it to the (only, nearest) rider; rider accepts.
  const offer = riderPage.getByRole("alert", { name: `Incoming offer for order #${orderId.slice(0, 8)}` });
  await expect(offer).toBeVisible({ timeout: 30_000 });
  await offer.getByRole("button", { name: "Accept" }).click();
  await expect(cust.getByText(/Rider is heading to the restaurant/)).toBeVisible();

  // 5. Rider picks up and delivers.
  await riderPage.getByRole("button", { name: "Picked up" }).click();
  await expect(cust.getByText(/Rider is on the way to you/)).toBeVisible();
  await riderPage.getByRole("button", { name: "Mark delivered" }).click();

  // 6. Customer's live page reaches DELIVERED without a reload.
  await expect(cust.getByRole("heading", { name: /Delivered at/ })).toBeVisible();

  // 7. Backend agrees.
  const order = await json(`/api/orders/${orderId}`, { headers: { authorization: `Bearer ${customer.token}` } });
  expect(order).toMatchObject({ id: orderId, status: "DELIVERED" });
  expect(typeof order.total).toBe("number");
  } finally {
    // Leave nothing behind for the next run: take the rider offline (otherwise it stays
    // dispatchable for up to 60 s after its last ping) and cancel an unfinished order.
    await fetch(`${API}/api/riders/${rider.id}/availability`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ online: false }),
    }).catch(() => undefined);
    const last = cust.url().split("/").pop()!;
    if (/^[0-9a-f-]{36}$/.test(last)) {
      await fetch(`${API}/api/orders/${last}/status`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${restaurant.token}` },
        body: JSON.stringify({ status: "CANCELLED", reason: "e2e cleanup" }),
      }).catch(() => undefined);
    }
    await Promise.all(contexts.map((c) => c.close()));
  }
});
