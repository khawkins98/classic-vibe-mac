/** Problems a first-time visitor hit when walking through the live site. */
import { expect as baseExpect, test, type Page } from "@playwright/test";

// The first build in a page loads the whole toolchain.
const expect = baseExpect.configure({ timeout: 45_000 });
const editor = "#cvm-pg-editor-mount .cm-content";
const status = "#cvm-pg-status";

async function open(page: Page) {
  await page.addInitScript(() => localStorage.setItem("cvm-welcome-seen", "1"));
  await page.goto("/");
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toBeVisible();
}

test("every pane fits on a tablet", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await open(page);
  for (const pane of ["files", "editor", "mac", "output"]) {
    const box = (await page.locator(`.cvm-pane-${pane}`).boundingBox())!;
    expect(box.x, pane).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, pane).toBeLessThanOrEqual(820);
    expect(box.y + box.height, pane).toBeLessThanOrEqual(1180);
  }
});

test("the reserved-shortcuts notice doesn't move the Mac mid-click", async ({ page }) => {
  // Firefox and Safari have no Keyboard Lock, so they show the notice.
  await page.addInitScript(() => Object.defineProperty(navigator, "keyboard", { value: undefined }));
  await open(page);
  const mac = page.locator("#emulator");
  const before = await mac.boundingBox();
  await mac.click();
  await expect(page.locator("#cvm-mac-reserved-keys-note")).toBeVisible();
  expect(await mac.boundingBox()).toEqual(before);
});

test("a new error scrolls into view, and leaves with its project", async ({ page }) => {
  test.setTimeout(120_000);
  await open(page);
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-build").click();
  await download;
  await page.locator(editor).fill("int main(void) { return missing; }");
  await page.locator("#cvm-pg-build").click();
  await expect(page.locator(status)).toContainText("missing");
  await expect(page.locator(".cvm-buildlog__diag--error").last()).toBeInViewport();
  await expect(page.getByText("Build failed", { exact: true })).toBeVisible();

  await page.locator("#cvm-files-project").selectOption("wasm-clock");
  await expect(page.getByRole("tab", { name: "clock.c", exact: true })).toBeVisible();
  await expect(page.locator(status)).toHaveText("");
  await expect(page.getByText("Build failed", { exact: true })).toHaveCount(0);
});
