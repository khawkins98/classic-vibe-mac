/** Unit tests for src/web/src/playground/macRoman.mjs. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeMacRoman,
  macVolumeName,
  unmappableChars,
} from "../../src/web/src/playground/macRoman.mjs";

test("text encodes as Mac Roman, composed or not", () => {
  const bytes = [0x43, 0x61, 0x66, 0x8e];
  assert.deepEqual([...encodeMacRoman("Café")], bytes);
  assert.deepEqual([...encodeMacRoman("Cafe\u0301")], bytes);
  assert.deepEqual([...encodeMacRoman("…—“”’")], [0xc9, 0xd1, 0xd2, 0xd3, 0xd5]);
});

test("the high half matches the platform's own macintosh decoder", () => {
  const bytes = Uint8Array.from({ length: 128 }, (_, i) => 0x80 + i);
  assert.deepEqual([...encodeMacRoman(new TextDecoder("macintosh").decode(bytes))], [...bytes]);
});

test("characters the Mac lacks become ? and are reported once", () => {
  assert.deepEqual([...encodeMacRoman("a→😀")], [0x61, 0x3f, 0x3f]);
  assert.deepEqual(unmappableChars("→ é →😀"), ["→", "😀"]);
});

test("volume names are legal on HFS", () => {
  assert.equal(macVolumeName("a:b", "X"), "a-b");
  assert.equal(macVolumeName("日本語のなまえです", "MyApp"), "MyApp");
  assert.equal(macVolumeName("x".repeat(40), "X").length, 27);
});
