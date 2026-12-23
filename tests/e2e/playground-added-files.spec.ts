import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";

const editor = "#cvm-pg-editor-mount .cm-content";
const header = "#define ANSWER 42\nint answer(void);";
const source = '#include "helpers.h"\nint answer(void) { return ANSWER; }';
const main = '#include "helpers.h"\nint main(void) { return answer(); }';

async function openHello(page: Page, url: string) {
  await page.addInitScript(() => localStorage.setItem("cvm-welcome-seen", "1"));
  await page.goto(url);
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toBeVisible();
}

async function addFile(page: Page, filename: string, contents: string) {
  page.once("dialog", dialog => dialog.accept(filename));
  await page.getByRole("button", { name: "Add a new file to this project" }).click();
  const tab = page.locator(`#cvm-pg-tabbar [data-file="${filename}"]`);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await page.locator(editor).fill(contents);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("option", { name: filename })).toBeVisible();
}

async function openZip(page: Page, file: string | Buffer) {
  await page.locator('[data-menu="file"]').click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Open .zip…" }).click();
  await (await chooser).setFiles(typeof file === "string" ? file : {
    name: "sources.zip", mimeType: "application/zip", buffer: file,
  });
}

test("Build links added C and header files and Build & Run diagnoses edits in them", async ({ page }) => {
  test.setTimeout(120_000);
  await openHello(page, "/");
  await page.locator(editor).fill(main);
  await addFile(page, "helpers.h", header);
  await addFile(page, "helpers.c", source);
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-build").click();
  expect((await download).suggestedFilename()).toMatch(/^WasmHello-.*\.bin$/);

  await page.locator(editor).fill('#error ADDED_FILE_COMPILED');
  await page.getByRole("option", { name: "hello.c" }).click();
  await expect(page.locator(editor)).toContainText("return answer()");
  await page.locator("#cvm-pg-buildrun").click();
  await expect(page.locator("#cvm-pg-status")).toContainText("ADDED_FILE_COMPILED");
});

test("Download and File → Open .zip restore starter and added files in a fresh session", async ({ page, browser }, testInfo) => {
  await openHello(page, "/");
  await page.locator(editor).fill(main);
  await addFile(page, "helpers.c", source);
  await addFile(page, "helpers.h", header);
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-download").click();
  const path = testInfo.outputPath("wasm-hello.zip");
  await (await download).saveAs(path);

  const fresh = await browser.newContext();
  try {
    const imported = await fresh.newPage();
    await openHello(imported, page.url());
    await openZip(imported, path);
    await expect(imported.locator(editor)).toContainText("return answer()");
    await imported.reload();
    for (const [filename, contents] of [["hello.c", main], ["helpers.c", source], ["helpers.h", header]] as const) {
      await imported.getByRole("tab", { name: filename, exact: true }).click();
      await expect(imported.locator(editor)).toHaveText(contents.replace(/\n/g, ""));
    }
  } finally {
    await fresh.close();
  }
});

test("partial ZIP overlays retain existing files and accept relative archive paths", async ({ page }) => {
  await openHello(page, "/");
  await addFile(page, "keep.h", header);
  page.on("dialog", dialog => dialog.accept()); // replace the edited copy
  const zip = new JSZip();
  zip.file("./wasm-hello/added.r", "/* imported resource */");
  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  await openZip(page, buffer);
  const added = page.getByRole("tab", { name: "added.r", exact: true });
  await expect(added).toBeVisible();
  zip.file("./wasm-hello/added.r", "/* updated resource */");
  const imported = page.waitForEvent("console", message => message.text().includes("open-zip: Imported"));
  await openZip(page, await zip.generateAsync({ type: "nodebuffer" }));
  await imported;
  await added.click();
  await expect(page.locator(editor)).toHaveText("/* updated resource */");
  await page.getByRole("tab", { name: "keep.h", exact: true }).click();
  await expect(page.locator(editor)).toContainText("int answer(void)");
});

test("the editor accepts input again only after an import replaces the active buffer", async ({ page }) => {
  page.on("dialog", dialog => dialog.accept()); // replace the edited copy
  await openHello(page, "/");
  await page.locator(editor).fill("old buffer");
  const zip = new JSZip();
  zip.file("wasm-hello/hello.c", main);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/*jszip*", async route => {
    await gate;
    await route.continue();
  });
  await openZip(page, await zip.generateAsync({ type: "nodebuffer" }));
  try {
    await expect(page.locator("dialog:modal")).toHaveText("Opening project ZIP…");
    await page.locator(editor).focus();
    await expect(page.locator(editor)).not.toBeFocused();
    await page.keyboard.type("stale edit");
  } finally {
    release();
  }
  await expect(page.locator(editor)).toContainText("return answer();");
  await page.reload();
  await expect(page.locator(editor)).toContainText("return answer();");
});

test("a failed file write rolls back its project membership", async ({ page }) => {
  await openHello(page, "/");
  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function(value, key) {
      if (key === "wasm-hello/retry.h") throw new DOMException("Test write failure", "QuotaExceededError");
      return add.call(this, value, key);
    };
  });
  page.once("dialog", dialog => dialog.accept("retry.h"));
  await page.getByRole("button", { name: "Add a new file to this project" }).click();
  await expect(page.locator("#cvm-pg-status")).toContainText("Test write failure");
  await page.reload();
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "retry.h", exact: true })).toHaveCount(0);
  await addFile(page, "retry.h", header);
});

test("a failed file-list read keeps the previous project and its added tabs", async ({ page }) => {
  await openHello(page, "/");
  await addFile(page, "keep.h", header);
  await page.evaluate(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function(key) {
      if (key === "cvm:user-files:wasm-hello-multi") throw new Error("Test read failure");
      return get.call(this, key);
    };
  });
  const picker = page.locator("#cvm-files-project");
  await picker.selectOption("wasm-hello-multi");
  await expect(page.locator("#cvm-pg-status")).toContainText("Couldn’t load the project file list");
  await expect(picker).toHaveValue("wasm-hello");
  await expect(page.getByRole("tab", { name: "keep.h", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(editor)).toContainText("int answer(void)");
});

test("an import remounts from storage if the active project cannot refresh", async ({ page }) => {
  page.on("dialog", dialog => dialog.accept()); // replace the edited copy
  await openHello(page, "/");
  await page.locator(editor).fill("old buffer");
  await page.evaluate(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function(key) {
      if (key === "cvm:user-files:wasm-hello") throw new Error("Test refresh failure");
      return get.call(this, key);
    };
  });
  const zip = new JSZip();
  zip.file("wasm-hello/hello.c", main);
  await openZip(page, await zip.generateAsync({ type: "nodebuffer" }));
  await expect(page.locator(editor)).toContainText("return answer();");
  await page.locator(editor).press("Control+End");
  await page.keyboard.insertText(" /* after import */");
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator(editor)).toContainText("return answer();");
  await expect(page.locator(editor)).toContainText("after import");
});
