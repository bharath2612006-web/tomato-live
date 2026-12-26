import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { expect, test, type Page } from "@playwright/test";

// A stand-in for Google that signs real tokens; the API verifies them as usual. Start the API with
//   GOOGLE_CLIENT_ID=e2e.apps.googleusercontent.com GOOGLE_JWKS_URL=http://127.0.0.1:4199/certs
const API = process.env.E2E_API_URL ?? "http://localhost:4100";
const CLIENT_ID = "e2e.apps.googleusercontent.com";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = randomUUID();
let google: Server;

test.beforeAll(async () => {
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };
  google = createServer((_req, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ keys: [jwk] })));
  await new Promise<void>((r) => google.listen(4199, "127.0.0.1", r));
});
test.afterAll(() => google.close());
test.beforeEach(async ({ request }) => {
  const { google_client_id } = await (await request.get(`${API}/api/auth/options`)).json();
  test.skip(google_client_id !== CLIENT_ID, "the API is not started with the stand-in client id");
});

function idToken(email: string, name: string) {
  const part = (x: object) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "RS256", kid: KID })}.${part({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: `g-${email}`, email, email_verified: true, name, iat: now, exp: now + 3600 })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
}

/** Google's script, reduced to a button that returns `token` when clicked. */
const useGoogle = (page: Page, token: string) => page.route("https://accounts.google.com/gsi/client", (r) => r.fulfill({
  contentType: "text/javascript",
  body: `let cb; window.google = { accounts: { id: { initialize: (o) => { if (o.client_id !== ${JSON.stringify(CLIENT_ID)}) throw new Error("client id"); cb = o.callback; }, renderButton: (el, o) => {
    const b = document.createElement("button"); b.textContent = "Continue with Google"; b.style.cssText = "height:40px;border:1px solid #747775;border-radius:4px;background:#fff;color:#1f1f1f;width:" + o.width + "px"; b.onclick = () => cb({ credential: ${JSON.stringify(token)} }); el.append(b); } } } };`,
}));

test("a new person signs in with Google, gets an account and orders", async ({ page, request }) => {
  await useGoogle(page, idToken(`${randomUUID()}@gmail.com`, "Meera Iyer"));
  await page.goto("/");
  await page.getByRole("link", { name: "Create your own account" }).click();
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect(page).toHaveURL(/\/customer$/);
  await page.getByRole("button", { name: "Account and display" }).click();
  await expect(page.getByRole("menuitem", { name: /Meera Iyer/ })).toBeVisible();
  await page.keyboard.press("Escape");
  // Nothing saved on this account yet: the order goes to the pin on the map.
  const { restaurants } = await (await request.get(`${API}/api/restaurants`)).json();
  await page.goto(`/customer/r/${restaurants[0].id}`);
  await page.getByRole("button", { name: "Add" }).first().click();
  await page.getByRole("button", { name: /Place order & pay/ }).click();
  await expect(page).toHaveURL(/\/customer\/orders\/[0-9a-f-]{36}/);
});

test("an existing account is connected with its password, once", async ({ page, request }) => {
  const email = `${randomUUID()}@gmail.com`;
  const reg = await (await request.post(`${API}/api/auth/register`, { data: { email, password: "longpassword", name: "Kiran" } })).json();
  await useGoogle(page, idToken(email, "Kiran G"));
  const signedInAs = () => page.evaluate(() => JSON.parse(localStorage.getItem("tomato.sessions.v1") ?? "{}").CUSTOMER?.user.id);
  await page.goto("/signup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect(page.getByRole("heading", { name: "Connect Google" })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await page.getByLabel("Password").fill("longpassword");
  await page.getByRole("button", { name: "Connect and sign in" }).click();
  await expect(page).toHaveURL(/\/customer$/);
  expect(await signedInAs()).toBe(reg.user.id);

  await page.evaluate(() => localStorage.clear());
  await page.goto("/signin");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect(page).toHaveURL(/\/customer$/);
  expect(await signedInAs()).toBe(reg.user.id);
});
