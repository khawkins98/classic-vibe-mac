import { expect, test, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import JSZip from "jszip";
import { buildAndRun, installFakeEmulator } from "./fakeEmulator";

// Cold toolchain start-up is slow on a busy machine.
test.describe.configure({ timeout: 90_000 });

const editor = "#cvm-pg-editor-mount .cm-content";

/** Open `sample` and duplicate it as `label`; returns the new project's id. */
async function duplicate(page: Page, sample: string, label: string): Promise<string> {
  await page.goto(`/?p=${sample}`);
  const project = page.locator("#cvm-pg-project");
  await expect(project).toHaveValue(sample);
  await expect(page.locator(editor)).toBeVisible();
  const answers = [label, "TEST"];
  const answer = (dialog: import("@playwright/test").Dialog) => dialog.accept(answers.shift());
  page.on("dialog", answer);
  await page.locator('[data-menu="file"]').click();
  await page.getByRole("menuitem", { name: /Duplicate as new project/ }).click();
  await expect(project).toHaveValue(/^user-/);
  page.off("dialog", answer);
  return project.inputValue();
}

async function openZip(page: Page, path: string | { name: string; mimeType: string; buffer: Buffer }) {
  await page.locator('[data-menu="file"]').click();
  const chooser = page.waitForEvent("filechooser");
  const outcome = page.waitForEvent("console", (m) => m.text().includes("open-zip: Import"));
  await page.getByRole("menuitem", { name: "Open .zip…" }).click();
  await (await chooser).setFiles(path);
  return (await outcome).text();
}

test("a duplicated Icon Gallery still finds its bundled icons", async ({ page }) => {
  await installFakeEmulator(page);
  // Match a static host: Vite's dev server answers unknown paths with index.html.
  await page.route("**/sample-projects/user-*/**", (route) => route.fulfill({ status: 404 }));
  await duplicate(page, "wasm-icon-gallery", "Gallery copy");
  await buildAndRun(page);
  await expect(page.locator("#cvm-pg-status")).toContainText("Done in", { timeout: 60_000 });
});

test("a duplicated project's .zip restores it here and in another browser", async ({ page, browser }, testInfo) => {
  await installFakeEmulator(page);
  const id = await duplicate(page, "wasm-hello", 'My <b>"app"</b>');
  await page.locator(editor).fill("int main(void) { return 7; }");
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-download").click();
  const zip = testInfo.outputPath("copy.zip");
  await (await download).saveAs(zip);

  // Same browser: overlays the existing project.
  await page.locator(editor).fill("changed since the export");
  expect(await openZip(page, zip)).toContain("Imported 1 file");
  await expect(page.locator(editor)).toHaveText("int main(void) { return 7; }");

  // Another browser: recreates it, and it can be picked again later. Files
  // that came along when someone re-zipped the folder don't get in the way.
  const rezipped = await JSZip.loadAsync(await readFile(zip));
  rezipped.file(`${id}/.DS_Store`, "junk");
  await writeFile(zip, await rezipped.generateAsync({ type: "nodebuffer" }));
  const other = await browser.newContext();
  try {
    const fresh = await other.newPage();
    await installFakeEmulator(fresh);
    await fresh.goto(new URL("/", page.url()).href);
    await expect(fresh.locator(editor)).toBeVisible();
    expect(await openZip(fresh, zip)).toContain("Imported 1 file");
    await expect(fresh.locator(editor)).toHaveText("int main(void) { return 7; }");
    await fresh.reload();
    const menu = fresh.locator("#cvm-files-project");
    await expect(menu).toHaveValue(id);
    await expect(menu.locator("option:checked")).toContainText('My <b>"app"</b>');
    await menu.selectOption("wasm-hello-multi");
    await expect(fresh.locator("#cvm-pg-project")).toHaveValue("wasm-hello-multi");
    await menu.selectOption(id);
    await expect(fresh.locator(editor)).toHaveText("int main(void) { return 7; }");
    await expect(fresh.locator("#cvm-pg-reset")).toBeEnabled();
  } finally {
    await other.close();
  }
});

test("a .zip for an unknown project without a description adds nothing", async ({ page }) => {
  await installFakeEmulator(page);
  await page.goto("/");
  await expect(page.locator(editor)).toBeVisible();
  const zip = new JSZip();
  zip.file("user-old-copy-abc/hello.c", "int main(void) { return 0; }");
  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  const outcome = await openZip(page, { name: "old.zip", mimeType: "application/zip", buffer });
  expect(outcome).toContain("doesn't describe it");
  await expect(page.locator('#cvm-pg-project option[value^="user-"]')).toHaveCount(0);
});
