import { expect, test, type Page } from "@playwright/test";
import { buildAndRun, installFakeEmulator } from "./fakeEmulator";

// Cold toolchain start-up is slow on a busy machine.
test.describe.configure({ timeout: 90_000 });

/** Build & Run through to a finished (or failed) boot, using the fake worker. */

const status = (page: Page) => page.locator("#cvm-pg-status");

async function expectBuildUnlocked(page: Page): Promise<void> {
  await expect(page.locator("#cvm-pg-build")).toBeEnabled();
  await expect(page.locator("#cvm-pg-buildrun")).toBeEnabled();
  await expect(page.locator("#cvm-playground")).not.toHaveAttribute("data-rebooting");
}

test("a second Build & Run replaces the Mac and the Console follows it", async ({ page }) => {
  await installFakeEmulator(page);
  await page.goto("/");
  await buildAndRun(page);
  await expect(status(page)).toContainText("Done in", { timeout: 60_000 });
  await expectBuildUnlocked(page);
  const consolePane = page.locator("#cvm-output-console");
  await expect(consolePane).toContainText("hello from boot 1");

  await buildAndRun(page);
  await expect(consolePane).toContainText("hello from boot 2");
  await expect(consolePane).toContainText("hello from boot 1");
  await expect(status(page)).toContainText("Done in");
  await expectBuildUnlocked(page);

  const workers = await page.evaluate(() => window.cvmFakeWorkers);
  expect(workers.map((w) => w.terminated)).toEqual([true, false]);
  expect(workers[1]!.disks).toHaveLength(2);
});

for (const [outcome, message] of [
  ["error", "fake ROM failure"],
  ["crash", "fake crash"],
] as const) {
  test(`an emulator ${outcome} during boot releases the build buttons`, async ({ page }) => {
    await installFakeEmulator(page, [outcome, "ready"]);
    await page.goto("/");
    await buildAndRun(page);
    await expect(status(page)).toContainText(message, { timeout: 60_000 });
    await expectBuildUnlocked(page);
    // And the next attempt works without a reload.
    await buildAndRun(page);
    await expect(status(page)).toContainText("Done in");
  });
}

test("a missing boot disk releases the build buttons", async ({ page }) => {
  await installFakeEmulator(page);
  await page.route("**/system755-vibe.dsk.json", (route) => route.fulfill({ status: 404 }));
  await page.goto("/");
  await buildAndRun(page);
  await expect(status(page)).toContainText("Boot disk manifest not found", { timeout: 60_000 });
  await expectBuildUnlocked(page);
});
