/**
 * project-meta.test.mjs — the project description inside exported .zips.
 * Archives can come from anyone, so most of this is about rejection.
 *
 * Run as: node --test tests/unit/project-meta.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { transpileWeb } from "./_transpile.mjs";

const url = transpileWeb(["playground/projectMeta.ts"]);
const { serializeProjectMeta, parseProjectMeta } = await import(
  url("playground/projectMeta.ts")
);

const sample = {
  id: "wasm-gallery",
  label: "Gallery",
  files: ["main.c", "main.r"],
  rezFile: "main.r",
  outputName: "Gallery.bin",
  appType: "APPL",
  appCreator: "CVGL",
  complexity: 6,
  binaryAssets: ["icons.rsrc.bin"],
};
const copy = {
  ...sample,
  id: "user-copy-abc1",
  label: "My copy",
  appCreator: "MINE",
  sourceProjectId: "wasm-gallery",
};

const parse = (change = {}, id = copy.id) =>
  parseProjectMeta(
    JSON.stringify({ ...JSON.parse(serializeProjectMeta(copy)), ...change }),
    id,
    [sample],
  );

test("round-trips a duplicated project, assets included", () => {
  assert.deepEqual(parse(), copy);
});

test("asset paths come from the sample, never from the archive", () => {
  assert.deepEqual(parse({ binaryAssets: ["../../evil.bin"] }).binaryAssets, ["icons.rsrc.bin"]);
});

test("a project with no traceable sample still imports, without assets", () => {
  for (const sourceProjectId of [undefined, "wasm-retired"]) {
    const p = parse({ sourceProjectId });
    assert.equal(p.sourceProjectId, undefined);
    assert.equal(p.binaryAssets, undefined);
  }
});

test("a long label is shortened rather than refused", () => {
  assert.equal(parse({ label: "x".repeat(300) }).label.length, 100);
});

for (const [name, change] of Object.entries({
  "another folder's id": { id: "user-other-1" },
  "unknown format": { format: 2 },
  "empty label": { label: "  " },
  "no files": { files: [] },
  "path in file name": { files: ["../main.c"], rezFile: null },
  "duplicate files": { files: ["main.c", "main.c"], rezFile: null },
  "rezFile outside the list": { rezFile: "other.r" },
  "path in outputName": { outputName: "../x.bin" },
  "bad creator": { appCreator: "TOOLONG" },
  "bad complexity": { complexity: 9 },
})) {
  test(`rejects ${name}`, () => assert.throws(() => parse(change), /invalid/));
}

test("rejects ids that could shadow a sample or break out of markup", () => {
  for (const id of ["wasm-gallery", 'user-"><img>']) {
    assert.throws(() => parse({ id }, id), /invalid id/);
  }
  assert.throws(() => parseProjectMeta("null", copy.id, [sample]), /invalid layout/);
  assert.throws(() => parseProjectMeta("{", copy.id, [sample]), /valid JSON/);
});
