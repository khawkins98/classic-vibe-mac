// Boot-disk reads: retry, then throw. Never hand the Mac made-up data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { transpileWeb } from "./_transpile.mjs";

const url = transpileWeb(["chunk-fetch.ts"]);
const { fetchChunk, CHUNK_RETRY_DELAYS_MS } = await import(url("chunk-fetch.ts"));

/** Each step is a response, or an Error to throw; the last one repeats. */
function fake(...steps) {
  const slept = [];
  let calls = 0;
  return {
    slept,
    calls: () => calls,
    get() {
      const step = steps[Math.min(calls++, steps.length - 1)];
      if (step instanceof Error) throw step;
      return step;
    },
    sleep: (ms) => slept.push(ms),
  };
}
const good = { status: 200, body: new Uint8Array([1, 2, 3]).buffer };

test("a good response is returned without waiting", () => {
  const f = fake(good);
  assert.deepEqual([...fetchChunk("u", f)], [1, 2, 3]);
  assert.deepEqual(f.slept, []);
});

test("recovers from a dropped connection and a server error", () => {
  const f = fake(new Error("offline"), { status: 503, body: null }, good);
  assert.deepEqual([...fetchChunk("u", f)], [1, 2, 3]);
  assert.deepEqual(f.slept, CHUNK_RETRY_DELAYS_MS.slice(0, 2));
});

for (const [name, step] of [
  ["network failure", new Error("offline")],
  ["HTTP error", { status: 404, body: new ArrayBuffer(8) }],
  ["empty body", { status: 200, body: new ArrayBuffer(0) }],
]) {
  test(`a lasting ${name} throws instead of returning blank data`, (t) => {
    t.mock.method(console, "error", () => {});
    const f = fake(step);
    assert.throws(() => fetchChunk("u", f), /couldn't be downloaded/);
    assert.equal(f.calls(), CHUNK_RETRY_DELAYS_MS.length + 1);
  });
}
