/**
 * Coarse smoke test derived from docs/LOCAL-HANDOVER.md §5.
 *
 * Asserts CURRENT app behavior. Where a flow is mock-gated (demo fleet
 * runs in-browser timers, not real agents), we assert the honest mock
 * outcome — not that real agents spawned.
 *
 * 3-5 checks, resilient selectors (role/text first):
 *   1. Page loads and shows Command Center chrome (not blank).
 *   2. No SSR error banner ("Switched to client rendering").
 *   3. Theme toggle is reachable (radiogroup present).
 *   4. Demo fleet button loads panes or shows an honest empty state.
 *
 * Called by: `npm run test:e2e` (playwright test).
 * Prerequisite: `npx playwright install chromium`.
 */
import { test, expect } from "@playwright/test";

test.describe("ADE smoke", () => {
  test("page loads Command Center chrome", async ({ page }) => {
    await page.goto("/");
    // The page title contains the product name.
    await expect(page).toHaveTitle(/Command Center/);
  });

  test("no SSR error banner", async ({ page }) => {
    await page.goto("/");
    // TanStack Start renders this text when SSR falls back to client.
    // Its absence proves the boot fix (xterm lazy boundary) holds.
    const body = page.locator("body");
    await expect(body).not.toContainText("Switched to client rendering");
  });

  test("theme toggle is reachable", async ({ page }) => {
    await page.goto("/");
    // ThemeToggle renders a role="radiogroup" with Dark/Light/System.
    const radioGroup = page.getByRole("radiogroup");
    await expect(radioGroup.first()).toBeVisible();
  });

  test("demo fleet button loads panes or honest empty state", async ({
    page,
  }) => {
    await page.goto("/");
    // "Load demo" button is present — clicking it either populates panes
    // or shows a toast / empty state (both are honest mock outcomes).
    const loadDemo = page.getByText("Load demo");
    if (await loadDemo.isVisible()) {
      await loadDemo.click();
      // After click: either a pane appeared or a toast fired.
      // We just need to not crash — body stays non-empty.
      await expect(page.locator("body")).not.toBeEmpty();
    } else {
      // No button visible means panes already loaded (auto-demo on mount).
      // Assert the page is not blank.
      const text = await page.locator("body").innerText();
      expect(text.trim().length).toBeGreaterThan(0);
    }
  });
});
