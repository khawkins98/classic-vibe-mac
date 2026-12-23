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
  page.once("dialog", (dialog) => dialog.accept());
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

test("opening a .zip asks before replacing saved edits, and Cancel keeps them", async ({ page }) => {
  const id = await duplicate(page, "wasm-hello", "Sunny Greeting");
  await page.locator(editor).fill("version one");
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toHaveCount(1);
  const zip = new JSZip();
  zip.file(`${id}/hello.c`, "a friend's version");
  const upload = { name: "theirs.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };

  let accept = false;
  const messages: string[] = [];
  page.on("dialog", (dialog) => {
    messages.push(dialog.message());
    return accept ? dialog.accept() : dialog.dismiss();
  });
  expect(await openZip(page, upload)).toContain("Import cancelled");
  await expect(page.locator(editor)).toHaveText("version one");
  expect(messages[0]).toContain("hello.c");
  expect(messages[0]).toContain('open "Sunny Greeting", choose File → Duplicate');
  await expect(page.locator("#cvm-pg-status")).toHaveText("Import cancelled.");

  accept = true;
  expect(await openZip(page, upload)).toContain("Imported 1 file");
  await expect(page.locator(editor)).toHaveText("a friend's version");
  // The same .zip again changes nothing, so there's no question.
  const asked = messages.length;
  await openZip(page, upload);
  expect(messages).toHaveLength(asked);
});

test("a duplicated project is named after itself on the Mac, and Share points to the .zip", async ({ page }) => {
  const id = await duplicate(page, "wasm-hello", "Sunny Greeting");
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-download").click();
  const zip = await JSZip.loadAsync(await readFile(await (await download).path()));
  expect(JSON.parse(await zip.file(`${id}/cvm-project.json`)!.async("string")).outputName).toBe("SunnyGreeting.bin");

  await page.locator("#cvm-pg-share").click();
  await expect(page.locator("#cvm-pg-status")).toContainText("click Download and share the .zip");
});

test("an app name can't clash with the project's own assets", async ({ page }) => {
  const id = await duplicate(page, "wasm-icon-gallery", "_Icons");
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-download").click();
  const zip = await JSZip.loadAsync(await readFile(await (await download).path()));
  expect(JSON.parse(await zip.file(`${id}/cvm-project.json`)!.async("string")).outputName).toBe("IconsApp.bin");
});

test("a damaged file in a .zip doesn't stop the others", async ({ page }) => {
  await page.goto("/?p=wasm-hello-multi");
  await expect(page.locator(editor)).toBeVisible();
  const zip = new JSZip();
  zip.file("wasm-hello-multi/main.c", "good main");
  zip.file("wasm-hello-multi/greet.c", "DAMAGE-ME");
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  // Declare the wrong uncompressed size for greet.c in the central directory.
  const entry = buffer.lastIndexOf("wasm-hello-multi/greet.c") - 46;
  buffer.writeUInt32LE(9999, entry + 24);
  expect(await openZip(page, { name: "damaged.zip", mimeType: "application/zip", buffer })).toContain("Imported 1 file");
  await page.getByRole("tab", { name: "main.c", exact: true }).click();
  await expect(page.locator(editor)).toHaveText("good main");
});
