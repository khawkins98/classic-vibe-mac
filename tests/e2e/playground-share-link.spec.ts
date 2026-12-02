import { expect, test } from "@playwright/test";

test("a damaged share link preserves the saved copy of the file", async ({ page }) => {
  const projectUrl = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173");
  projectUrl.search = "?p=wasm-hello&f=hello.c";
  const edited = "/* shared edit */";
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");

  projectUrl.searchParams.set("c", Buffer.from(edited).toString("base64url"));
  await page.goto(projectUrl.href);
  await expect(editor).toHaveText(edited);

  projectUrl.searchParams.set("c", Buffer.from([0x1f, 0x8b, 0x08]).toString("base64url"));
  await page.goto(projectUrl.href);
  await expect(editor).toHaveText(edited);

  projectUrl.searchParams.set("c", "");
  await page.goto(projectUrl.href);
  await expect(editor).toHaveText("");
});

test("refreshing keeps later edits and the original link still opens the shared copy", async ({ page, browser }) => {
  const original = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173");
  original.search = "?p=wasm-hello&f=hello.c&extra=keep";
  original.hash = "section";
  original.searchParams.set("c", Buffer.from("shared version").toString("base64url"));
  const cleaned = new URL(original);
  cleaned.searchParams.delete("c");
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");
  await page.goto(original.href);
  await expect(editor).toHaveText("shared version");
  await expect(page).toHaveURL(cleaned.href);
  await editor.fill("my later edit");
  await expect(page.getByRole("tab", { name: "hello.c, unsaved changes" })).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toHaveCount(1);
  await page.reload();
  await expect(editor).toHaveText("my later edit");

  const recipient = await browser.newPage();
  try {
    await recipient.goto(original.href);
    await expect(recipient.locator("#cvm-pg-editor-mount .cm-content")).toHaveText("shared version");
  } finally {
    await recipient.close();
  }
});

test("a later durable save consumes the link after the import write fails", async ({ page }) => {
  const original = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173");
  original.search = "?p=wasm-hello&f=hello.c";
  original.searchParams.set("c", Buffer.from("imported").toString("base64url"));
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "files" && value?.content === "imported") {
        throw new DOMException("Test write failure", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await page.goto(original.href);
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");
  await expect(editor).toHaveText("imported");
  await expect(page).toHaveURL(original.href);
  await editor.fill("saved after retry");
  await expect(page).toHaveURL(url => !url.searchParams.has("c"));
  await page.reload();
  await expect(editor).toHaveText("saved after retry");
});
