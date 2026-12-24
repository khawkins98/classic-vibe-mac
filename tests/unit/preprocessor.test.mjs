/**
 * preprocessor.test.mjs — Node-side unit tests for preprocessor.ts.
 *
 * Track 4 of Issue #30: smoke coverage for the JS preprocessor against
 * (a) synthetic conditional-compilation cases, (b) the real reader.r and
 * macweather.r the playground actually compiles.
 *
 * The preprocessor is pure TypeScript (no DOM, no Emscripten), so these
 * tests run in plain Node with no browser harness. We compile through
 * tsc on the fly via tsx — tsx is not a dependency, so we hand-roll the
 * compile by importing the .ts file via a transpile shim.
 *
 * Run as: node tests/unit/preprocessor.test.mjs
 */

import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import assert from "node:assert/strict";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

// On-the-fly transpile: drive tsc on the playground sources into a temp
// dir, then import the JS. Slower than the test runs but keeps test
// dependencies near-zero.
function transpilePlayground() {
  const out = mkdtempSync(join(tmpdir(), "cvm-pp-test-"));
  // Use the workspace's tsc; emit ESM so we can dynamic-import.
  const tscPath = join(REPO, "node_modules", ".bin", "tsc");
  // Compile only the files we actually need so we don't pull in the
  // editor.ts → CodeMirror chain.
  // moduleResolution=bundler matches src/web/tsconfig.json. The
  // previous "node" alias resolves to "node10" in TS6 and that mode
  // is deprecated (error TS5107). "bundler" is the modern equivalent
  // for our vite-bundled workflow and works in TS 5+ as well.
  execSync(
    `${tscPath} src/web/src/playground/preprocessor.ts ` +
      `--target ES2020 --module ES2020 --moduleResolution bundler ` +
      `--esModuleInterop --skipLibCheck --strict ` +
      `--outDir ${out}`,
    { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] },
  );
  return out;
}

const outDir = transpilePlayground();
// tsc emits flat (no original path) when only one source file is passed
// as a positional argument and rootDir is the file's containing dir.
const { preprocess, mapDiagnosticsToSource } = await import(join(outDir, "preprocessor.js"));

// ── Test infrastructure ─────────────────────────────────────────────────

let pass = 0;
let fail = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ok  ${name}`);
    pass++;
  } catch (e) {
    console.error(`  FAIL ${name}\n       ${e.message}`);
    fail++;
  }
}

function makeVfs(files) {
  return {
    read(name) {
      return files.get(name);
    },
    canonicalName(name) {
      return name;
    },
  };
}

// ── Tests ───────────────────────────────────────────────────────────────

test("plain content passes through", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess("hello\nworld\n", "in.r", vfs);
  assert.equal(r.diagnostics.length, 0);
  assert.match(r.output, /hello/);
  assert.match(r.output, /world/);
});

test("strips C-style comments but preserves line count", () => {
  const vfs = makeVfs(new Map());
  const input = "a\n/* comment\nspans\nlines */\nb\n";
  const r = preprocess(input, "in.r", vfs);
  // The newline count of the output should match the input (or differ by
  // at most one trailing empty string from split). The point of the test
  // is that downstream Rez "error on line N" still maps to the same N
  // the user sees in their editor.
  const inLines = input.split("\n").length;
  const outLines = r.output.split("\n").length;
  assert.ok(
    Math.abs(outLines - inLines) <= 1,
    `line count drift too large: in=${inLines} out=${outLines}`,
  );
  assert.match(r.output, /a/);
  assert.match(r.output, /b/);
  assert.doesNotMatch(r.output, /comment/);
});

test("// comments stripped", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess("a // hello\nb\n", "in.r", vfs);
  assert.match(r.output, /a /);
  assert.doesNotMatch(r.output, /hello/);
});

test("// inside a string is preserved", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(`x = "//notacomment";\n`, "in.r", vfs);
  assert.match(r.output, /\/\/notacomment/);
});

test("#define + object-like substitution", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(
    "#define FOO 42\nresult = FOO + 1;\n",
    "in.r",
    vfs,
  );
  assert.equal(r.diagnostics.length, 0);
  assert.match(r.output, /result = 42 \+ 1/);
});

test("#define function-like with arg substitution", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(
    "#define ADD(a,b) ((a) + (b))\nx = ADD(2, 3);\n",
    "in.r",
    vfs,
  );
  assert.equal(r.diagnostics.length, 0);
  assert.match(r.output, /x = \(\(2\) \+ \(3\)\)/);
});

test("#ifdef/#endif honours macro table", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(
    "#define X\n#ifdef X\nyes\n#endif\n#ifdef Y\nno\n#endif\n",
    "in.r",
    vfs,
  );
  assert.match(r.output, /yes/);
  assert.doesNotMatch(r.output, /\bno\b/);
});

test("#if/#else honours expression", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(
    "#if 1+1 == 2\ntwo\n#else\nfour\n#endif\n",
    "in.r",
    vfs,
  );
  assert.match(r.output, /two/);
  assert.doesNotMatch(r.output, /four/);
});

test("#elif chain picks the first true branch", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(
    "#define X 2\n#if X == 1\none\n#elif X == 2\ntwo\n#elif X == 3\nthree\n#else\nother\n#endif\n",
    "in.r",
    vfs,
  );
  assert.match(r.output, /two/);
  assert.doesNotMatch(r.output, /one/);
  assert.doesNotMatch(r.output, /three/);
});

test("#include resolves through VFS", () => {
  const vfs = makeVfs(new Map([["other.r", "from-other\n"]]));
  const r = preprocess(`#include "other.r"\nfrom-main\n`, "in.r", vfs);
  assert.equal(r.diagnostics.length, 0);
  assert.match(r.output, /from-other/);
  assert.match(r.output, /from-main/);
});

test("#include guard pattern", () => {
  // Include the same file twice — the second include's body should be
  // omitted thanks to the standard #ifndef guard.
  const headerBody =
    "#ifndef _H_\n#define _H_\nguarded-body\n#endif\n";
  const vfs = makeVfs(new Map([["h.r", headerBody]]));
  const r = preprocess(
    `#include "h.r"\n#include "h.r"\n`,
    "in.r",
    vfs,
  );
  // Should appear exactly once in the output.
  const matches = r.output.match(/guarded-body/g) ?? [];
  assert.equal(matches.length, 1, `expected 1 match, got ${matches.length}`);
});

test("#error surfaces a diagnostic", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(`#error this is bad\n`, "in.r", vfs);
  assert.equal(r.diagnostics.length, 1);
  assert.equal(r.diagnostics[0].severity, "error");
  assert.match(r.diagnostics[0].message, /this is bad/);
});

test("missing #include surfaces a diagnostic", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(`#include "nope.r"\n`, "in.r", vfs);
  assert.equal(r.diagnostics.length, 1);
  assert.equal(r.diagnostics[0].severity, "error");
});

test("predefined macros honoured", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(`x = TRUE;\n`, "in.r", vfs, { TRUE: "1" });
  assert.match(r.output, /x = 1/);
});

// Real-source preprocessor sanity check. Picks a current wasm-* sample's
// .r file to verify the preprocessor handles a non-trivial real input
// against the bundled RIncludes. Was reader.r + macweather.r before the
// legacy demo apps retired (#276). wasm-bounce's .r is a representative
// modern sample: minimal but uses #include + WIND/SIZE declarations.
test("real wasm-bounce .r preprocesses against bundled RIncludes", () => {
  const src = readFileSync(
    join(REPO, "src", "app", "wasm-bounce", "bounce.r"),
    "utf8",
  );
  const RINC = join(REPO, "src", "web", "public", "wasm-rez", "RIncludes");
  const headers = new Map();
  for (const f of ["Multiverse.r", "Processes.r", "Menus.r", "Windows.r", "Dialogs.r", "MacTypes.r"]) {
    headers.set(f, readFileSync(join(RINC, f), "utf8"));
  }
  const vfs = makeVfs(headers);
  const r = preprocess(src, "bounce.r", vfs, {
    Rez: "1",
    DeRez: "0",
    true: "1",
    false: "0",
    TRUE: "1",
    FALSE: "0",
  });
  // We expect zero error-severity diagnostics. Warnings are tolerable.
  const errs = r.diagnostics.filter((d) => d.severity === "error");
  assert.deepEqual(
    errs,
    [],
    `unexpected errors: ${errs.map((e) => `${e.file}:${e.line}: ${e.message}`).join("; ")}`,
  );
  // The output should contain the type definitions from Multiverse.r —
  // 'WIND', etc. — and the user's resource definitions.
  assert.match(r.output, /type 'WIND'/);
  assert.match(r.output, /resource 'WIND' \(128\)/);
});

test("## in macro body emits warning diagnostic", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(`#define PASTE(a,b) a##b\nPASTE(foo,bar)\n`, "in.r", vfs);
  const warns = r.diagnostics.filter(
    (d) => d.severity === "warning" && /token-pasting/.test(d.message),
  );
  assert.equal(warns.length, 1, `expected 1 token-pasting warning, got ${warns.length}`);
});

test("#param stringification in macro body emits warning diagnostic", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(`#define STR(x) #x\nSTR(hello)\n`, "in.r", vfs);
  const warns = r.diagnostics.filter(
    (d) => d.severity === "warning" && /stringification/.test(d.message),
  );
  assert.equal(warns.length, 1, `expected 1 stringification warning, got ${warns.length}`);
});

test("#if understands hex and suffixed numbers", () => {
  const vfs = makeVfs(new Map());
  const yes = (cond, defs = "") =>
    /yes/.test(preprocess(`${defs}#if ${cond}\nyes\n#endif\n`, "in.r", vfs).output);
  assert.ok(yes("VER > 0x0600", "#define VER 0x0700\n"));
  assert.ok(yes("0x10 == 16"));
  assert.ok(yes("0X1FUL == 31"));
  assert.ok(!yes("1L > 5"));
});

test("#if and #elif inside a skipped block aren't evaluated", () => {
  const vfs = makeVfs(new Map());
  const r = preprocess(
    "#if 0\n#if FOO(1)\na\n#endif\n#ifdef X\nb\n#elif FOO(1)\nc\n#else\nd\n#endif\n#endif\nend\n",
    "in.r",
    vfs,
  );
  assert.deepEqual(r.diagnostics, []);
  assert.equal(r.output.trim(), "end");
});

test("macro parameters aren't replaced inside string literals", () => {
  const r = preprocess('#define STR(x) "x marks" x\nSTR(5)\n', "in.r", makeVfs(new Map()));
  assert.equal(r.output.trim(), '"x marks" 5');
});

test("a // comment ends at a CR-only line ending", () => {
  const r = preprocess("// note\rkept\r", "in.r", makeVfs(new Map()));
  assert.match(r.output, /kept/);
});

test("lineMap points output lines back at the file and line the user wrote", () => {
  const vfs = {
    read: (n) => (n === "b.r" ? "one\ntwo" : undefined),
    canonicalName: (n) => `p:${n}`,
  };
  const r = preprocess('#define A 1\n#include "b.r"\nfirst \\\nglued\nlast', "top.r", vfs);
  const lines = r.output.split("\n");
  const at = (text) => {
    const line = lines.findIndex((l) => l.includes(text)) + 1;
    const [d] = mapDiagnosticsToSource(
      [{ file: "/in.r", line, column: 1, message: "", severity: "error" }],
      r.lineMap,
    );
    return `${d.file}:${d.line}`;
  };
  assert.equal(at("two"), "b.r:2");
  assert.equal(at("first"), "top.r:3");
  assert.equal(at("last"), "top.r:5");
});

test("errors in an included file name it without the VFS prefix", () => {
  const vfs = { read: () => "#error no", canonicalName: (n) => `p:${n}` };
  const r = preprocess('#include "b.r"', "top.r", vfs);
  assert.equal(r.diagnostics[0].file, "b.r");
});

// ── Summary ─────────────────────────────────────────────────────────────

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
