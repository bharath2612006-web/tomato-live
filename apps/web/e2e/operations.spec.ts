import { expect, test, type Page } from "@playwright/test";

const API = process.env.E2E_API_URL ?? "http://localhost:4100";

async function adminPage(page: Page, path: string) {
  const res = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@demo.tomato.live", password: "Tomato@123" }) });
  const s = await res.json();
  await page.addInitScript((x) => localStorage.setItem("tomato.sessions.v1", JSON.stringify(x)), {
    ADMIN: { token: s.access_token, user: s.user, expires_at: Date.now() + 600_000 },
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(path);
  return errors;
}

test("command center: search opens the restaurant, layers and scope change, details close", async ({ page }) => {
  const errors = await adminPage(page, "/ops");
  const search = page.getByRole("combobox", { name: "Search the map" });
  await expect(search).toBeVisible({ timeout: 60_000 }); // the tools appear once the base map has loaded
  await search.fill("Indiranagar");
  await page.getByRole("option", { name: /Indiranagar Biryani Co\..*Restaurant/ }).click();
  await expect(page.getByRole("heading", { name: "Indiranagar Biryani Co." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Open orders" })).toBeVisible();
  await page.getByRole("button", { name: "Close details" }).click();
  await expect(page.getByRole("heading", { name: "Live events" })).toBeVisible();

  await page.getByRole("button", { name: "Show", exact: true }).click();
  const offline = page.getByRole("menuitemcheckbox", { name: "Offline riders" });
  await expect(offline).not.toBeChecked();
  await offline.click();
  await expect(offline).toBeChecked();
  await page.keyboard.press("Escape");

  const scoped = page.waitForResponse((r) => r.url().includes("/api/ops/overview?scope=real") && r.ok());
  await page.getByRole("radio", { name: "Demo" }).click();
  await scoped;
  expect(errors).toEqual([]);
});

test("delays: picking an order asks support about that order", async ({ page }) => {
  const errors = await adminPage(page, "/ops/delays");
  const orders = page.getByRole("region", { name: "Orders" });
  const first = orders.getByRole("listitem").first();
  await expect(first.or(page.getByRole("heading", { name: "Nothing is delayed" }))).toBeVisible();
  test.skip((await first.count()) === 0, "no delayed order in this database");
  await first.getByRole("button").click();
  await expect(page.getByRole("textbox", { name: "Order ID" })).toHaveValue(/^[0-9a-f-]{36}$/);
  await expect(page.getByText("No order picked")).toBeHidden();
  expect(errors).toEqual([]);
});

test("the color mode survives a reload without a flash of the other mode", async ({ page }) => {
  await adminPage(page, "/ops/system");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Account and display" }).click();
  await page.getByRole("menuitem", { name: "Dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const html = await (await page.request.get("/ops/system")).text();
  expect(html).toContain('data-theme="dark"'); // the server already renders the chosen mode
});

test("simulation lab: the first click on Stop is shown at once and ends the run", async ({ page }) => {
  const errors = await adminPage(page, "/ops/sim");
  await page.getByRole("radio", { name: "Rider shortage" }).click();
  await page.getByRole("button", { name: "Start simulation" }).click();
  await expect(page.getByText("Running", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(3000); // some orders are in the kitchen
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stopping" })).toBeDisabled({ timeout: 1000 });
  await expect(page.getByRole("button", { name: "Pause" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Start simulation" })).toBeVisible({ timeout: 4000 });
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
