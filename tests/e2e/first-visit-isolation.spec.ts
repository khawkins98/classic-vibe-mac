import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/**
 * GitHub Pages can't send the COOP/COEP headers the Mac needs, so
 * coi-serviceworker adds them and reloads the page once. The dev server sends
 * the headers itself, which hides that path from every other spec. These tests
 * serve the real script from a plain server without the headers.
 */
const SCRIPT = readFileSync(
  join(__dirname, "../../src/web/public/coi-serviceworker.min.js"),
  "utf8",
);

// Holds the worker in "installing", so a page that reloads too early always
// loses the race instead of losing it about half the time.
const SLOW_INSTALL = `
if (typeof window === "undefined") {
  self.addEventListener("install", (e) =>
    e.waitUntil(new Promise((done) => setTimeout(done, 1000))));
}`;

let server: Server | undefined;
let pageRequests = 0;

async function serve(script: string): Promise<string> {
  const s = createServer((req, res) => {
    if (req.url === "/coi-serviceworker.min.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(script);
    } else if (req.url === "/") {
      pageRequests++;
      res.setHeader("Content-Type", "text/html");
      res.end('<!doctype html><script src="./coi-serviceworker.min.js"></script>');
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  server = s;
  await new Promise<void>((ready) => s.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/`;
}

test.afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

for (const [name, script] of [
  ["normally", SCRIPT],
  ["slowly", SCRIPT + SLOW_INSTALL],
] as const) {
  test(`a first visit becomes isolated after one reload when the worker installs ${name}`, async ({
    page,
  }) => {
    pageRequests = 0;
    await page.goto(await serve(script));

    await page.waitForFunction(() => window.crossOriginIsolated, undefined, {
      timeout: 10_000,
    });
    // Long enough for a reload loop to show itself.
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);
    expect(pageRequests).toBe(2);
    // WebKit rejects `credentialless` on the emulator's worker script.
    const coep = await page.evaluate(async () =>
      (await fetch("/")).headers.get("Cross-Origin-Embedder-Policy"));
    expect(coep).toBe("require-corp");
  });
}
