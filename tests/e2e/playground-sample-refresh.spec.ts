import { expect, test, type Page } from "@playwright/test";

// After a new deploy, unedited sample files are refreshed on the next visit.
// A file that fails to download must be retried, not left stale for good.

const KEY = "wasm-debug-console/console.c";

/** Run one read or write against the playground's IndexedDB. */
async function idb(page: Page, store: "files" | "ui-state", key: string, value?: string) {
  return page.evaluate(
    ([store, key, value]) =>
      new Promise<unknown>((resolve, reject) => {
        const open = indexedDB.open("cvm-playground");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(store!, "readwrite");
          const s = tx.objectStore(store!);
          const req = value === undefined ? s.get(key!) : s.put(value, key!);
          tx.oncomplete = () => (open.result.close(), resolve(req.result));
          tx.onerror = () => reject(tx.error);
        };
      }),
    [store, key, value] as const,
  );
}

async function visit(page: Page) {
  await page.goto("/");
  await page.locator("#cvm-pg-tabbar [role='tab']").first().waitFor({ state: "attached" });
}

/** Visit with a stale sample stored, while its new version can't be fetched. */
async function visitWithFailedRefresh(page: Page) {
  await visit(page);
  await idb(page, "files", KEY, "old sample");
  await idb(page, "ui-state", "bundleVersion", "previous-deploy");
  const url = `**/sample-projects/${KEY}`;
  await page.route(url, (route) => route.abort());
  await visit(page);
  expect(await idb(page, "files", KEY)).toBe("old sample");
  await page.unroute(url);
}

test("a sample that failed to refresh is retried on the next visit", async ({ page }) => {
  await visitWithFailedRefresh(page);
  await visit(page);
  expect(await idb(page, "files", KEY)).toContain("#include <cvm_log.h>");
  // Settled: later visits leave the file alone.
  await idb(page, "files", KEY, "my edit");
  await visit(page);
  expect(await idb(page, "files", KEY)).toBe("my edit");
});

test("the retry keeps edits made in the meantime", async ({ page }) => {
  await visitWithFailedRefresh(page);
  await idb(page, "files", KEY, "my edit");
  await visit(page);
  expect(await idb(page, "files", KEY)).toBe("my edit");
});
