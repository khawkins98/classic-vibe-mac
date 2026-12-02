import { expect, test } from "@playwright/test";

test("Open Quickly keeps an unmatched query editable", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cvm-welcome-seen", "1"));
  await page.goto(process.env.CVM_BASE_URL ?? "/");
  await page.getByRole("combobox", { name: /Switch project/ }).selectOption("wasm-bounce");
  const source = page.getByRole("tab", { name: "bounce.c" });
  const resource = page.getByRole("tab", { name: "bounce.r" });
  await source.click();
  await source.press("Control+p");

  const dialog = page.getByRole("dialog", { name: "Open Quickly" });
  const search = dialog.getByRole("combobox", { name: "File name" });
  const list = dialog.getByRole("listbox", { name: "Matching files" });
  const status = dialog.getByRole("status");
  await expect(search).toBeFocused();
  await search.fill("missing-file");
  await expect(status).toHaveText("No matching files");
  await expect(status).toBeVisible();
  await expect(list.getByRole("option")).toHaveCount(0);
  await expect(search).not.toHaveAttribute("aria-activedescendant", /.*/);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("missing-file");
  await expect(source).toHaveAttribute("aria-selected", "true");

  await status.click();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await page.keyboard.type("x");
  await expect(search).toHaveValue("missing-filex");

  await search.fill("bounce");
  await expect(status).toBeEmpty();
  await page.keyboard.press("ArrowDown");
  const selected = list.getByRole("option", { name: "bounce.r", selected: true });
  await expect(selected).toBeVisible();
  await expect(search).toHaveAttribute("aria-activedescendant", (await selected.getAttribute("id"))!);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(resource).toHaveAttribute("aria-selected", "true");

  await resource.press("Control+p");
  await search.fill("missing-file");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(resource).toBeFocused();
});
