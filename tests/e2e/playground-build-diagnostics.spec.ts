import { gzipSync } from "node:zlib";
import { expect as baseExpect, test, type Page } from "@playwright/test";

// The first build in a page loads the whole toolchain.
const expect = baseExpect.configure({ timeout: 45_000 });

const editor = "#cvm-pg-editor-mount .cm-content";
const status = "#cvm-pg-status";

async function openHello(page: Page, source: string) {
  await page.addInitScript(() => localStorage.setItem("cvm-welcome-seen", "1"));
  await page.goto("/");
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toBeVisible();
  await page.locator(editor).fill(source);
}

async function addFile(page: Page, filename: string, contents: string) {
  page.once("dialog", (dialog) => dialog.accept(filename));
  await page.getByRole("button", { name: "Add a new file to this project" }).click();
  await expect(page.locator(`#cvm-pg-tabbar [data-file="${filename}"]`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.locator(editor).fill(contents);
}

/** Build and return the MacBinary that downloads. */
async function build(page: Page): Promise<Buffer> {
  const download = page.waitForEvent("download");
  await page.locator("#cvm-pg-build").click();
  const stream = await (await download).createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

test("a C error is marked on its own line", async ({ page }) => {
  test.setTimeout(120_000);
  await openHello(page, "int main(void)\n{\n  int a = 1;\n  a = missing_name;\n  return a;\n}");
  await page.locator("#cvm-pg-build").click();
  await expect(page.locator(status)).toContainText("hello.c:4");
  await expect(page.locator(`${editor} .cm-lintRange-error`)).toHaveText("  a = missing_name;");
});

test("a misspelled function is reported as an error where it's called", async ({ page }) => {
  test.setTimeout(120_000);
  await openHello(page, 'int main(void)\n{\n  DrawStrin("x");\n  return 0;\n}');
  await page.locator("#cvm-pg-build").click();
  await expect(page.locator(status)).toContainText("error: undefined reference to `DrawStrin'");
  await expect(page.locator(status)).toContainText("hello.c:3");
});

test("an added .r file is compiled, and every failed build names the right line", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openHello(page, "int main(void) { return 0; }");
  await addFile(page, "my.r", 'data \'TEXT\' (128) { "Caf\u00e9\u2026" };');
  const bin = await build(page);
  // Mac Roman, not UTF-8.
  expect(bin.includes(Buffer.from([0x43, 0x61, 0x66, 0x8e, 0xc9]))).toBe(true);

  // The second and later Rez runs used to lose their error text.
  for (const word of ["bogus", "nonsense"]) {
    await page.locator(editor).fill(`#define A 1\n#define B 2\n\ndata 'TEXT' (1) { ${word} };`);
    await page.locator("#cvm-pg-build").click();
    await expect(page.locator(status)).toContainText("my.r:4");
    await expect(page.locator(`${editor} .cm-lintRange-error`)).toContainText(word);
  }
});

test("an unfinished .r file is reported at its end, and odd characters get a warning", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openHello(page, "int main(void) { return 0; }");
  await addFile(page, "my.r", '#include "Multiverse.r"\nresource \'STR \' (128) {\n"a \u2192 b"');
  await page.locator("#cvm-pg-build").click();
  await expect(page.locator(status)).toContainText("at the end of the file");
  await expect(page.locator(status)).toContainText("my.r:3");
  await expect(page.locator(".cvm-buildlog__diag--warning")).toContainText("my.r:3:1");
});

test("a function defined twice is named, in the file that repeats it", async ({ page }) => {
  test.setTimeout(120_000);
  await openHello(page, "int helper(void) { return 1; }\nint main(void) { return helper(); }");
  await addFile(page, "again.c", "int helper(void) { return 2; }");
  await page.locator("#cvm-pg-build").click();
  await expect(page.locator(status)).toContainText("multiple definition of `helper'");
  await expect(page.locator(status)).toContainText("again.c");
});

test("a failed Rez download is retried on the next build", async ({ page }) => {
  test.setTimeout(120_000);
  await openHello(page, "int main(void) { return 0; }");
  await addFile(page, "my.r", "data 'TEXT' (128) { \"ok\" };");
  await page.route("**/wasm-rez/wasm-rez.js", (route) => route.abort());
  await page.locator("#cvm-pg-build").click();
  await expect(page.locator(status)).toContainText("Failed to load");
  await page.unroute("**/wasm-rez/wasm-rez.js");
  expect((await build(page)).length).toBeGreaterThan(128);
});

test("a share link to a header with thousands of plain lines doesn't freeze the page", async ({
  page,
}) => {
  const c = gzipSync("int found(void);\n" + "a\n".repeat(20_000)).toString("base64url");
  await page.addInitScript(() => localStorage.setItem("cvm-welcome-seen", "1"));
  await page.goto(`/?p=wasm-hello-multi&f=greet.h&c=${c}`);
  // Took over 20 s when the routine list used one regex for the whole file.
  await expect(page.locator("#cvm-pg-routines")).toContainText("found", { timeout: 10_000 });
});
