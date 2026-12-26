import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const API = process.env.E2E_API_URL ?? "http://localhost:4100";
const newEmail = () => `${randomUUID()}@signup.test`;
const signedInAs = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("tomato.sessions.v1") ?? "{}").CUSTOMER?.user ?? null);

async function fill(page: Page, v: { name?: string; email: string; password: string }) {
  if (v.name !== undefined) await page.getByLabel("Name").fill(v.name);
  await page.getByLabel("Email").fill(v.email);
  await page.getByLabel("Password").fill(v.password);
}

test("a new person creates an account, orders, and signs in again later", async ({ page, request }) => {
  const email = newEmail();
  const sent: string[] = [];
  page.on("request", (r) => r.url().endsWith("/api/auth/register") && r.method() === "POST" && sent.push(r.url()));
  await page.goto("/");
  await page.getByRole("link", { name: "Create your own account" }).click();
  await expect(page.getByRole("heading", { name: "Create account" })).toBeVisible();
  await fill(page, { name: "Meera Iyer", email, password: "longpassword" });
  await page.getByRole("button", { name: "Create account" }).dblclick();
  await expect(page).toHaveURL(/\/customer$/);
  expect(await signedInAs(page)).toMatchObject({ role: "CUSTOMER", name: "Meera Iyer", email });
  expect(sent).toHaveLength(1);

  const { restaurants } = await (await request.get(`${API}/api/restaurants`)).json();
  await page.goto(`/customer/r/${restaurants[0].id}`);
  await page.getByRole("button", { name: "Add" }).first().click();
  await page.getByRole("button", { name: /Place order & pay/ }).click();
  await expect(page).toHaveURL(/\/customer\/orders\/[0-9a-f-]{36}/);

  await page.goto("/");
  await page.getByRole("button", { name: "Account and display" }).click();
  await page.getByRole("menuitem", { name: "Sign out customer" }).click();
  await expect.poll(() => signedInAs(page)).toBeNull();
  await page.goto("/signin");
  await fill(page, { email: email.toUpperCase(), password: "longpassword" });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/customer$/);
  expect(await signedInAs(page)).toMatchObject({ name: "Meera Iyer" });
});

test("mistakes are shown at their field, and an email that is taken leads to sign-in", async ({ page, request }) => {
  const email = newEmail();
  await request.post(`${API}/api/auth/register`, { data: { email, password: "longpassword", name: "Kiran" } });
  await page.goto("/signin");
  await page.getByRole("button", { name: "New here? Create an account" }).click();
  await fill(page, { name: "  ", email: "", password: "short" });
  await page.getByRole("button", { name: "Create account" }).click();
  for (const field of ["Name", "Email", "Password"]) await expect(page.getByLabel(field)).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("Enter a valid email address.").first()).toBeVisible();

  await fill(page, { name: "Kiran", email, password: "another-password" });
  await expect(page.getByLabel("Name")).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("This email already has an account. Sign in instead.").first()).toBeVisible();
  await page.getByRole("button", { name: "I already have an account" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveValue(email);
  await expect(page.getByLabel("Password")).toHaveValue("");
});

test("only customers can create an account, and the demo account stays one click away", async ({ page }) => {
  for (const path of ["/ops", "/restaurant", "/rider"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page.getByRole("button", { name: "New here? Create an account" })).toHaveCount(0);
  }
  await page.goto("/customer");
  await page.getByRole("button", { name: "New here? Create an account" }).click();
  await expect(page.getByLabel("Email")).toHaveValue("");
  await expect(page.getByLabel("Password")).toHaveValue("");
  await page.getByRole("button", { name: "I already have an account" }).click();
  await expect(page.getByLabel("Email")).toHaveValue("asha@demo.tomato.live");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.poll(() => signedInAs(page)).toMatchObject({ email: "asha@demo.tomato.live" });
});
