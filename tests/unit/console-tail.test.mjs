// What the Console tab is sent as the cvm_log() file changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { transpileWeb } from "./_transpile.mjs";

const url = transpileWeb(["consoleTail.ts"]);
const { consoleTail } = await import(url("consoleTail.ts"));

const tail = (before, after) => {
  const r = consoleTail(new TextEncoder().encode(before), new TextEncoder().encode(after));
  return r && [new TextDecoder().decode(r.bytes), r.reset];
};

for (const [name, before, after, expected] of [
  ["unchanged", "one\n", "one\n", null],
  ["first output", "", "one\n", ["one\n", false]],
  ["appended", "one\n", "one\ntwo\n", ["two\n", false]],
  ["emptied", "one\n", "", ["", true]],
  ["restarted, shorter", "one\ntwo\n", "new\n", ["new\n", true]],
  ["restarted, same length", "one\n", "new\n", ["new\n", true]],
  ["restarted, already longer", "one\n", "second run\n", ["second run\n", true]],
]) {
  test(name, () => assert.deepEqual(tail(before, after), expected));
}
