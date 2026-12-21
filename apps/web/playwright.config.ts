import { defineConfig, devices } from "@playwright/test";

// Runs against the real stack: API + worker on :4100 and the web app on :3200
// (`pnpm dev` from the repo root). The web server is reused if already running.
export default defineConfig({
  testDir: "./e2e",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1, // runs share one dispatch area; parallel runs would steal each other's riders
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_WEB_URL ?? "http://localhost:3200",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } }],
  webServer: {
    command: "pnpm dev",
    url: process.env.E2E_WEB_URL ?? "http://localhost:3200",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
