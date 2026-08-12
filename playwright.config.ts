/**
 * Playwright configuration for ADE e2e smoke tests.
 *
 * Called by: `npm run test:e2e` (runs `playwright test`).
 * Prerequisite: `npx playwright install chromium` must be run first —
 * browser binaries are NOT bundled with the repo.
 *
 * webServer starts `npm run dev` on port 8080; reuseExistingServer lets a
 * manually started dev server satisfy the check without a cold boot.
 * workers: 1 (serial) because the dev server is shared state.
 */
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:8080",
  },
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
  webServer: {
    command: "npm run dev",
    port: 8080,
    reuseExistingServer: true,
  },
});
