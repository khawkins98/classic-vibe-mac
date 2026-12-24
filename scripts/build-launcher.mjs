#!/usr/bin/env node
/*
 * build-launcher.mjs — compile src/app/build-launcher/launcher.c with the
 * vendored wasm toolchain, for build-boot-disk.sh to put in Startup Items.
 * No npm packages needed.
 *
 * Usage: node scripts/build-launcher.mjs <output.bin>
 *
 * hcopy -m names the installed file from the MacBinary header, so the
 * name is set there.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCompilePipeline } from "../src/web/src/playground/compilePipeline.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = join(REPO, "src/web/public/wasm-cc1");
const SOURCE = join(REPO, "src/app/build-launcher/launcher.c");

const NAME = "Build & Run Launcher";
const out = process.argv[2];
if (!out) {
  console.error("Usage: build-launcher.mjs <output.bin>");
  process.exit(2);
}

/** The MacBinary II header checksum (CRC-16/XMODEM); hcopy checks it. */
function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0);
    crc &= 0xffff;
  }
  return crc;
}

async function loadTool(name, sysroot) {
  const { default: factory } = await import(join(BUNDLE, name));
  const stderr = [];
  const Module = await factory({
    noInitialRun: true,
    print: (s) => stderr.push(s),
    printErr: (s) => stderr.push(s),
    locateFile: (p) => join(BUNDLE, p),
  });
  if (sysroot) {
    const blob = new Uint8Array(readFileSync(join(BUNDLE, `${sysroot}.bin`)));
    const index = JSON.parse(readFileSync(join(BUNDLE, `${sysroot}.index.json`), "utf8"));
    for (const { p, o, l } of index) {
      const path = `/sysroot/${p}`;
      Module.FS.mkdirTree(dirname(path));
      Module.FS.writeFile(path, blob.subarray(o, o + l));
    }
  }
  return { Module, stderr };
}

const result = await runCompilePipeline(
  {
    sources: [{ filename: "launcher.c", content: readFileSync(SOURCE, "utf8") }],
    optLevel: "O0",
  },
  {
    loadCc1: () => loadTool("cc1.mjs", "sysroot"),
    loadAs: () => loadTool("as.mjs"),
    loadLd: () => loadTool("ld.mjs", "sysroot-libs"),
    loadElf2Mac: () => loadTool("Elf2Mac.mjs"),
  },
);
if (!result.ok) {
  console.error(`launcher failed to compile (${result.failedStage}):`);
  console.error(result.stderrPerStage.join("\n"));
  process.exit(1);
}
const bin = Buffer.from(result.bin);
bin.fill(0, 1, 65);
bin[1] = bin.write(NAME, 2, "latin1");
bin.writeUInt16BE(crc16(bin.subarray(0, 124)), 124);
writeFileSync(out, bin);
console.log(`[launcher] wrote ${out} (${result.bin.length} bytes)`);
