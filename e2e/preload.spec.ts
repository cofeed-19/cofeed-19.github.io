import { test, expect } from "./fixtures";
import { setupMockFeed, MOCK_FEED_URL } from "./helpers/mockFeeds";

// The observer below relies on FeedSection being the only h3 in the app.
test.describe("Preload before mount", () => {
  test("feeds render immediately on reload without waiting for network", async ({ page }) => {
    // First visit: add feed. The article becomes visible only after the
    // ["feeds"] refetch reads it back from IndexedDB, so no extra wait is needed.
    await setupMockFeed(page);
    await page.fill('input[placeholder*="https://"]', MOCK_FEED_URL);
    await page.click('button:has-text("Add feeds")');
    await expect(page.locator('a:has-text("Test Article 1")')).toBeVisible();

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

    await expect(page.locator('h3:has-text("Test Feed")')).toBeVisible();
    await expect(page.locator('a:has-text("Test Article 1")')).toBeVisible();

    // The guarantee of #98: the first mounted frame already has the feeds.
    // Without the prefetch, React commits an empty list before IndexedDB answers.
    expect(await page.evaluate(() => (window as unknown as { mountedWithoutFeeds: boolean }).mountedWithoutFeeds)).toBe(false);
  });

  test("app still mounts when IndexedDB fails", async ({ page }) => {
    await page.addInitScript(() => {
      indexedDB.open = () => {
        throw new Error("IndexedDB unavailable");
      };
    });
    await page.reload();

    await expect(page.locator('input[placeholder*="https://"]')).toBeVisible();
  });

  test("app still mounts when the IndexedDB read is slow", async ({ page }) => {
    await page.addInitScript(() => {
      const addEventListener = IDBRequest.prototype.addEventListener;
      IDBRequest.prototype.addEventListener = function (type, listener, options) {
        if (type === "success" || type === "error") {
          return addEventListener.call(
            this,
            type,
            (event) => setTimeout(() => listener.call(this, event), 10000),
            options
          );
        }
        return addEventListener.call(this, type, listener, options);
      };
    });
    await page.reload();

    await expect(page.locator('input[placeholder*="https://"]')).toBeVisible();
  });
});
