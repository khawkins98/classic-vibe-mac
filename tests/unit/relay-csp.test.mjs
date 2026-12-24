/** The live CSP must allow a configured Ethernet relay, and only then. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveConfig } from "vite";
import { REPO } from "./_transpile.mjs";

const root = join(REPO, "src/web");
const html = readFileSync(join(root, "index.html"), "utf8");

async function policyFor(relay) {
  process.env.VITE_ETHERNET_WS_BASE = relay;
  try {
    const config = await resolveConfig({ root, logLevel: "silent" }, "build");
    const plugin = config.plugins.find((p) => p.name === "cvm-relay-csp");
    const out = plugin.transformIndexHtml(html);
    return /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(out)[1];
  } finally {
    delete process.env.VITE_ETHERNET_WS_BASE;
  }
}

test("the policy allows the relay's origin and nothing else", async () => {
  assert.match(
    await policyFor("wss://relay.example.workers.dev/path"),
    /connect-src 'self' https: wss:\/\/relay\.example\.workers\.dev;/,
  );
  assert.match(await policyFor(""), /connect-src 'self' https:;/);
});
