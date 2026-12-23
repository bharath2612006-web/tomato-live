import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const API = process.env.E2E_API_URL ?? "http://localhost:4100";

async function json(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

/** Drags the first new ticket by its Accept button. */
async function dragByButton(page: Page, dx: number, dy: number) {
  const box = (await page.getByRole("button", { name: "Accept", exact: true }).boundingBox())!;
  const [x, y] = [box.x + 40, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
}

test("kitchen: a ticket dragged by its button moves only when dropped on the next station, and only once", async ({ page }) => {
  const actors = await json("/api/eval/actors", undefined, { riders: 0, restaurants: 1, customers: 1, near: { lat: 12.926, lng: 77.6762 }, rider_capacity: 2 });
  const [customer, restaurant] = [actors.customers[0], actors.restaurants[0]];
  const menu = (await json(`/api/restaurants/${restaurant.id}`, customer.token)).menu;
  const order = await json("/api/orders", customer.token, { restaurant_id: restaurant.id, items: [{ menu_item_id: menu[0].id, quantity: 1 }] }, { "idempotency-key": randomUUID() });
  await json("/api/payments/mock/checkout", customer.token, { order_id: order.id });
  const me = await json("/api/auth/me", restaurant.token);
  const session = { token: restaurant.token, user: { id: me.user.id, role: "RESTAURANT", name: me.user.name }, expires_at: Date.now() + 3600_000 };
  await page.addInitScript((s) => localStorage.setItem("tomato.sessions.v1", JSON.stringify(s)), { RESTAURANT: session });

  const sent: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith(`/api/orders/${order.id}/status`)) sent.push(r.postDataJSON().status); });
  await page.goto("/restaurant");
  await expect(page.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
  await page.waitForTimeout(800); // the ticket drops onto the rail first

  await dragByButton(page, 30, 60);
  await page.waitForTimeout(800); // it swings back; a stray click would have sent a request by now
  expect(sent).toEqual([]);

  await dragByButton(page, 300, 20);
  await expect(page.getByRole("button", { name: "Mark ready" })).toBeVisible();
  expect(sent).toEqual(["ACCEPTED"]);
  await json(`/api/orders/${order.id}/status`, restaurant.token, { status: "CANCELLED", reason: "browser test" });
});
