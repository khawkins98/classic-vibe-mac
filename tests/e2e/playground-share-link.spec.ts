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
  page.once("dialog", dialog => dialog.accept()); // replaces the shared edit above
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

test("a share link asks before replacing saved edits, and Cancel keeps them", async ({ page }) => {
  const link = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173");
  link.search = "?p=wasm-hello&f=hello.c";
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");
  const messages: string[] = [];
  let accept = false;
  page.on("dialog", dialog => {
    messages.push(dialog.message());
    return accept ? dialog.accept() : dialog.dismiss();
  });

  await page.goto(link.href);
  await editor.fill("my work");
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toHaveCount(1);

  link.searchParams.set("c", Buffer.from("their version").toString("base64url"));
  await page.goto(link.href);
  await expect(editor).toHaveText("my work");
  await expect(page.locator("#cvm-pg-status")).toContainText("Kept your saved copy of hello.c");
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("hello.c");
  await page.reload();
  await expect(editor).toHaveText("my work");
  expect(messages).toHaveLength(1);

  accept = true;
  await page.goto(link.href);
  await expect(editor).toHaveText("their version");
  expect(messages).toHaveLength(2);
  // Opening the same version again has nothing to lose, so no question.
  await page.goto(link.href);
  await expect(editor).toHaveText("their version");
  expect(messages).toHaveLength(2);
});

test("a share link opens without asking when the file was never edited", async ({ page }) => {
  const link = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173");
  link.search = "?p=wasm-hello&f=hello.c";
  let asked = false;
  page.on("dialog", dialog => { asked = true; return dialog.dismiss(); });
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");
  await page.goto(link.href);
  await expect(editor).toContainText("in-browser C compile-and-run demo");
  link.searchParams.set("c", Buffer.from("their version").toString("base64url"));
  await page.goto(link.href);
  await expect(editor).toHaveText("their version");
  expect(asked).toBe(false);
});

test("source handed over from wasm-retro-cc asks before replacing saved edits", async ({ page }) => {
  const home = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173").href;
  const handoff = `${home}#cvm-import-source=${Buffer.from("handed over").toString("base64url")}`;
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");
  let accept = false;
  let asked = 0;
  page.on("dialog", dialog => { asked++; return accept ? dialog.accept() : dialog.dismiss(); });
  await page.goto(home);
  await editor.fill("my work");
  await expect(page.getByRole("tab", { name: "hello.c", exact: true })).toHaveCount(1);

  // Same path with a new fragment doesn't navigate, so leave the page first.
  await page.goto("about:blank");
  await page.goto(handoff);
  await expect(editor).toHaveText("my work");
  expect(asked).toBe(1);

  accept = true;
  await page.goto("about:blank");
  await page.goto(handoff);
  await expect(editor).toHaveText("handed over");
  expect(asked).toBe(2);
});

test("source handed over from wasm-retro-cc opens, whatever was open before", async ({ page }) => {
  const home = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173").href;
  const editor = page.locator("#cvm-pg-editor-mount .cm-content");
  await page.goto(home);
  await page.locator("#cvm-files-project").selectOption("wasm-snake");
  await expect(page.getByRole("tab", { name: "snake.c", exact: true })).toHaveCount(1);
  await expect(editor).toContainText("snake");

  await page.goto("about:blank");
  await page.goto(`${home}#cvm-import-source=${Buffer.from("handed over").toString("base64url")}`);
  await expect(editor).toHaveText("handed over");
  await expect(page.locator("#cvm-pg-project")).toHaveValue("wasm-hello");
  // Nothing was updated on this visit, so nothing should claim it was.
  await expect(page.locator(".cvm-pg-banner--info")).toHaveCount(0);
});

test("a link to a project this browser doesn't have says so", async ({ page }) => {
  const link = new URL(process.env.CVM_BASE_URL ?? "/", "http://localhost:5173");
  for (const search of ["?p=user-sunny-abc&f=hello.c", "?p=wasm-hello&f=message.h"]) {
    link.search = search;
    await page.goto(link.href);
    await expect(page.locator("#cvm-pg-status")).toContainText("isn't in this browser");
  }
});
