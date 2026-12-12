import { test, expect } from "./fixtures";

test.describe("Device sync", () => {
  test("shows sync options in the usage panel", async ({ page }) => {
    await page.locator('summary:has-text("Usage")').click();
    await page.locator('summary:has-text("Sync devices")').click();

    await expect(
      page.getByText(/Sync feeds and favorites directly between two browsers/)
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Create sync code" })
    ).toBeVisible();

    const connectButton = page.getByRole("button", {
      name: "Connect",
      exact: true,
    });
    await expect(connectButton).toBeDisabled();

    await page.getByLabel("Sync code").fill("test-sync-code");
    await expect(connectButton).toBeEnabled();
  });
});
