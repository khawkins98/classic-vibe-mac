import { expect, test, type Page } from "@playwright/test";
import { hashString } from "../../src/web/src/playground/persistenceCore";

// After a new deploy, unedited sample files are refreshed on the next visit.
// A file that fails to download must be retried, not left stale for good.

const KEY = "wasm-debug-console/console.c";

/** Run one request against a store in the playground's IndexedDB. */
async function idb(page: Page, store: string, key: string, value?: unknown): Promise<unknown> {
  return page.evaluate(
    ({ store, key, value }) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("cvm-playground");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(store, "readwrite");
          const s = tx.objectStore(store);
          const req: IDBRequest = value === undefined ? s.get(key) : s.put(value, key);
          tx.oncomplete = () => {
            open.result.close();
            resolve(req.result);
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    { store, key, value },
  );
}

const save = (page: Page, content: string) => idb(page, "files", KEY, { content });
const saved = async (page: Page) =>
  ((await idb(page, "files", KEY)) as { content: string } | undefined)?.content;

async function visit(page: Page) {
  await page.goto("/");
  await page.locator("#cvm-pg-tabbar [role='tab']").first().waitFor({ state: "attached" });
}

/** Visit with a stale sample stored, while its new version can't be fetched. */
async function visitWithFailedRefresh(page: Page) {
  await visit(page);
  await save(page, "old sample");
  await idb(page, "ui-state", `seedHash:${KEY}`, hashString("old sample"));
  await idb(page, "ui-state", "bundleVersion", "previous-deploy");
  const url = `**/sample-projects/${KEY}`;
  let attempts = 0;
  await page.route(url, (route) => (attempts++, route.abort()));
  await visit(page);
  expect(attempts).toBe(1);
  expect(await saved(page)).toBe("old sample");
  await page.unroute(url);
}

test("a sample that failed to refresh is retried on the next visit", async ({ page }) => {
  await visitWithFailedRefresh(page);
  await visit(page);
  expect(await saved(page)).toContain("#include <cvm_log.h>");
  // Settled: later visits leave the file alone.
  await save(page, "my edit");
  await visit(page);
  expect(await saved(page)).toBe("my edit");
});

test("the retry keeps edits made in the meantime", async ({ page }) => {
  await visitWithFailedRefresh(page);
  await save(page, "my edit");
  await visit(page);
  expect(await saved(page)).toBe("my edit");
});

test("files we didn't seed survive a deploy, even if a refresh would fail", async ({ page }) => {
  // What a .zip import or a hand-over link leaves behind: no seed hash.
  await visit(page);
  await save(page, "imported work");
  const url = `**/sample-projects/${KEY}`;
  await page.route(url, (route) => route.abort());
  for (const online of [false, true]) {
    if (online) await page.unroute(url);
    await idb(page, "ui-state", "bundleVersion", "previous-deploy");
    await visit(page);
    expect(await saved(page)).toBe("imported work");
  }
});
