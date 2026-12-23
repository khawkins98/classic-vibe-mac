// Which queued mouse and key events reach the Mac in one hand-off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { transpileWeb } from "./_transpile.mjs";

const url = transpileWeb(["inputBatch.ts"]);
const { inputBatchLength } = await import(url("inputBatch.ts"));

const move = { type: "mousemove", x: 1, y: 1 };
const down = { type: "mousedown", button: 0 };
const up = { type: "mouseup", button: 0 };
const key = { type: "keydown", keyCode: 0, modifiers: 0 };

for (const [name, queue, expected] of [
  ["nothing queued", [], 0],
  ["moves collapse", [move, move, move], 3],
  ["the pointer arrives before the press", [move, down], 1],
  ["a fast tap keeps its press", [down, up], 1],
  ["a drag starts where it was pressed", [down, move, move], 1],
  ["one key at a time", [key, key], 1],
  ["a key can go with a click", [down, key, up], 2],
]) {
  test(name, () => assert.equal(inputBatchLength(queue), expected));
}
