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

test("quick taps reach the Mac one at a time, after the pointer, even when it stalls", async ({ page }) => {
  await installFakeEmulator(page);
  await page.goto("/");
  await buildAndRun(page);
  const canvas = page.locator("#emulator canvas");
  await expect(canvas).toBeVisible({ timeout: 60_000 });

  // Stand in for the Mac's end of the input buffer: read it 60 times a
  // second, except for one 200 ms stall like a slow disk read.
  const seen = await canvas.evaluate(async (el: HTMLCanvasElement) => {
    const input = new Int32Array(window.cvmFakeWorkers.at(-1)!.input);
    const events: Array<{ what: string; at: number }> = [];
    const started = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      if (now - started < 200 || Atomics.load(input, 0) !== 2) return;
      if (input[1]) events.push({ what: `move ${input[2]},${input[3]}`, at: now });
      if (input[4] !== -1) events.push({ what: input[4] ? "down" : "up", at: now });
      input[1] = 0;
      Atomics.store(input, 0, 0);
    }, 1000 / 60);
    const box = el.getBoundingClientRect();
    const at = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true, pointerId: 1 };
    for (const type of ["pointermove", "pointerdown", "pointerup", "pointerdown", "pointerup"]) {
      el.dispatchEvent(new PointerEvent(type, at));
    }
    await new Promise((done) => setTimeout(done, 900));
    clearInterval(timer);
    return events;
  });
  expect(seen.map((e) => e.what.split(" ")[0])).toEqual(["move", "down", "up", "down", "up"]);
  for (let i = 1; i < seen.length; i++) {
    expect(seen[i]!.at - seen[i - 1]!.at).toBeGreaterThan(30);
  }
});

test("the whole Mac screen fits its pane, without the reserved-keys notice", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await installFakeEmulator(page);
  await page.goto("/");
  await expect(page.locator("#cvm-mac-reserved-keys-note")).toBeHidden();
  await buildAndRun(page);
  const canvas = page.locator("#emulator canvas");
  await expect(canvas).toBeVisible({ timeout: 60_000 });
  const inner = (await canvas.boundingBox())!;
  const outer = (await page.locator("#emulator").boundingBox())!;
  expect(inner.y).toBeGreaterThanOrEqual(outer.y);
  expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
  expect(inner.width / inner.height).toBeCloseTo(4 / 3, 1);
});
