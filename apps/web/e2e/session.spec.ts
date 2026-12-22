import { expect, test, type BrowserContext, type Page } from "@playwright/test";

const API = process.env.E2E_API_URL ?? "http://localhost:4100";
const KEY = "tomato.sessions.v1";

/** Real login from the web origin, so the browser stores the HttpOnly refresh cookie. */
async function signIn(page: Page) {
  await page.goto("/");
  await page.evaluate(
    async ([api, key]) => {
      const res = await fetch(`${api}/api/auth/login`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "asha@demo.tomato.live", password: "Tomato@123" }),
      });
      const r = await res.json();
      if (!res.ok) throw new Error(JSON.stringify(r));
      localStorage.setItem(key!, JSON.stringify({ CUSTOMER: { token: r.access_token, user: r.user, expires_at: Date.now() + r.expires_in * 1000 } }));
    },
    [API, KEY],
  );
}
const stored = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "{}").CUSTOMER ?? null, KEY);
const patch = (page: Page, change: object) =>
  page.evaluate(([k, c]) => {
    const all = JSON.parse(localStorage.getItem(k as string)!);
    Object.assign(all.CUSTOMER, c);
    localStorage.setItem(k as string, JSON.stringify(all));
  }, [KEY, change] as const);
function countRefreshes(ctx: BrowserContext) {
  const statuses: number[] = [];
  ctx.on("response", (r) => r.url().endsWith("/api/auth/refresh") && r.request().method() === "POST" && statuses.push(r.status()));
  return statuses;
}

test("two tabs with an expired access token renew once and both stay signed in", async ({ context }) => {
  const a = await context.newPage();
  await signIn(a);
  await patch(a, { expires_at: Date.now() - 1000 });
  const refreshes = countRefreshes(context);
  const b = await context.newPage();
  await Promise.all([a.goto("/customer/orders"), b.goto("/customer/orders")]);
  // Judge by the expiry: a JWT issued twice within one second is byte-for-byte the same.
  await expect.poll(async () => (await stored(a))?.expires_at > Date.now()).toBe(true);
  await expect(b).toHaveURL(/\/customer\/orders/);
  await a.waitForTimeout(1500);
  expect(refreshes).toEqual([200]);
  expect((await stored(a)).token).toBe((await stored(b)).token);
  // The refresh token itself is out of reach of page scripts.
  expect(await a.evaluate(() => document.cookie)).not.toContain("tl_refresh");
});

test("a token the API rejects is renewed and the request retried", async ({ context }) => {
  const page = await context.newPage();
  await signIn(page);
  const { token } = await stored(page);
  await patch(page, { token: token.slice(0, -6) + "AAAAAA" });
  const refreshes = countRefreshes(context);
  const ok = page.waitForResponse((r) => r.url().includes("/api/orders") && r.request().method() === "GET" && r.status() === 200);
  await page.goto("/customer/orders");
  await ok;
  expect(refreshes).toEqual([200]);
});

test("after signing out elsewhere the page returns to signed out instead of looping", async ({ context }) => {
  const page = await context.newPage();
  await signIn(page);
  await page.evaluate((api) => fetch(`${api}/api/auth/logout`, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: '{"role":"CUSTOMER"}' }), API);
  await patch(page, { expires_at: 0 });
  const refreshes = countRefreshes(context);
  await page.goto("/customer/orders");
  await expect.poll(() => stored(page)).toBeNull();
  await page.waitForTimeout(1500);
  expect(refreshes).toEqual([401]);
});
