/** Unit test for src/web/src/copyFrame.ts. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { transpileWeb } from "./_transpile.mjs";

const { copyFrame } = await import(transpileWeb(["copyFrame.ts"])("copyFrame.ts"));

test("copies the dirty rect in RGB order and makes it opaque", () => {
  const src = Uint8Array.from([1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 0]);
  const dst = new Uint8ClampedArray(16);
  copyFrame(src, dst, 2, { top: 1, left: 0, bottom: 2, right: 1 });
  assert.deepEqual([...dst], [0, 0, 0, 0, 0, 0, 0, 0, 7, 8, 9, 255, 0, 0, 0, 0]);
});
