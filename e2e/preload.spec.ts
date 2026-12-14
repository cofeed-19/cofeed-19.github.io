import { test, expect } from "./fixtures";
import { setupMockFeed, MOCK_FEED_URL } from "./helpers/mockFeeds";

test.describe("Preload before mount", () => {
  test("feeds render immediately on reload without waiting for network", async ({ page }) => {
    // First visit: add feed, let it persist to IndexedDB
    await setupMockFeed(page);
    await page.fill('input[placeholder*="https://"]', MOCK_FEED_URL);
    await page.click('button:has-text("Add feeds")');
    await expect(page.locator('a:has-text("Test Article 1")')).toBeVisible();
    await page.waitForTimeout(500);

    // Second visit: block network entirely, and record every DOM frame in
    // which the app is mounted but the stored feed is missing.
    await page.route(MOCK_FEED_URL, () => { /* never fulfills */ });
    await page.addInitScript(() => {
      const w = window as unknown as { mountedWithoutFeeds: boolean };
      w.mountedWithoutFeeds = false;
      new MutationObserver(() => {
        const root = document.getElementById("root");
        if (root?.childElementCount && !root.querySelector("h3")) {
          w.mountedWithoutFeeds = true;
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.reload();

    // Assert immediately — no waitForTimeout, no waitFor polling.
    // If this fails, preload is not working (data arrives after mount).
    await expect(page.locator('h3:has-text("Test Feed")')).toBeVisible({ timeout: 500 });
    await expect(page.locator('a:has-text("Test Article 1")')).toBeVisible({ timeout: 500 });

    // The guarantee of #98: the first mounted frame already has the feeds.
    // Without the prefetch, React commits an empty list before IndexedDB answers.
    expect(await page.evaluate(() => (window as unknown as { mountedWithoutFeeds: boolean }).mountedWithoutFeeds)).toBe(false);
  });
});
