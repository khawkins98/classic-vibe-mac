/**
 * asmDriver.ts — recompiles the open C file for the Show Assembly palette.
 */

import type { EditorView } from "@codemirror/view";
import {
  isAsmPaletteOpen,
  onAsmPaletteOpen,
  setAsmStatus,
  setAsmMeter,
  setAsmContent,
  setAsmStderr,
} from "./asm-palette";
import { getOptLevel } from "../settings";
import { readOrSeedFile } from "./persistence";
import { loadBuildPipeline } from "./projectBuild";
import type { SampleProject } from "./types";

export interface AsmDriverDeps {
  baseUrl: string;
  getView(): EditorView;
  getProject(): SampleProject;
  current: { readonly project: string; readonly filename: string };
}

/** Returns a debounced "recompile if the palette is open" function. */
export function mountAsmDriver(deps: AsmDriverDeps): () => void {
  // ── Show Assembly palette driver (wasm-retro-cc #17 / cv-mac #64) ──────
  //
  // The UI itself (WinBox, status line, meter, the read-only m68k CM view)
  // lives in `asm-palette.ts`. This module owns only the *compile pipeline*
  // — file fetching, sibling resolution, debouncing, sequence guards —
  // because that part is tightly coupled to the editor's project/file
  // state. Results are pushed into the palette via its setter functions
  // (no-op when the palette is closed, which is how the closed-by-default
  // gating works — `schedule` short-circuits on
  // `isAsmPaletteOpen() === false`, so pages whose user never opens the
  // palette pay zero cc1 cost).
  //
  // Recompile triggers (all → schedule):
  //   • Palette open (handled below via `onAsmPaletteOpen`) — fires an
  //     immediate, non-debounced compile so the viewer doesn't sit empty.
  //   • Main editor doc change AND current file is .c/.h (the
  //     editor's updateListener)
  //   • File switch into a .c/.h file (the tail of switchTo)
  //   • Optimization-level change (the onOptLevelChange subscription)
  //
  // Serialization: cc1 has shared MEMFS — concurrent compileToAsm() calls
  // would race on /tmp/in.c. We assign a monotonic asmSeq to each call;
  // older calls drop their result if a newer one started while they were
  // awaiting. The debounce means even fast typing only spawns one in-flight
  // compile, but the seq guard covers the seam between debounce-fire and
  // promise resolution.
  const ASM_DEBOUNCE_MS = 500;
  let asmDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let asmSeq = 0;

  function isCSource(filename: string): boolean {
    return /\.(c|h|cpp|hpp|cc|hh)$/i.test(filename);
  }

  async function runAsmCompile(): Promise<void> {
    if (!isAsmPaletteOpen()) return;
    if (!isCSource(deps.current.filename)) {
      setAsmStatus(
        `${deps.current.filename} isn't a C source — switch to a .c tab to compile.`,
        "info",
      );
      setAsmStderr("");
      return;
    }
    const seq = ++asmSeq;
    setAsmStatus("Compiling…", "info");
    setAsmMeter("compiling…");

    const source = deps.getView().state.doc.toString();
    const fname = deps.current.filename;

    // Gather project sibling files so quoted `#include "x.h"` in the
    // active buffer resolves. We read from IDB (or seed) — only the
    // active file uses the live editor buffer.
    const proj = deps.getProject();
    const siblings: Array<{ name: string; content: string }> = [];
    for (const f of proj.files) {
      if (f === fname) continue;
      if (!isCSource(f)) continue;
      try {
        siblings.push({
          name: f,
          content: await readOrSeedFile(deps.baseUrl, proj.id, f),
        });
      } catch {
        // Skip unreadable siblings — cc1 will surface a clear "No such
        // file" if the omission breaks the compile.
      }
    }
    if (seq !== asmSeq) return; // tab switch / edit raced the await

    let result;
    try {
      const { compileToAsm } = await loadBuildPipeline();
      result = await compileToAsm(deps.baseUrl, source, fname, {
        siblings,
        optLevel: getOptLevel(),
      });
    } catch (e) {
      if (seq !== asmSeq) return;
      setAsmStatus(`cc1 load failed: ${(e as Error).message}`, "err");
      setAsmMeter("error");
      return;
    }
    if (seq !== asmSeq) return; // a newer call superseded us

    if (!result.ok) {
      const first = result.diagnostics[0];
      setAsmStatus(
        first
          ? `${first.severity}: ${first.message} (${first.file}:${first.line}:${first.column})`
          : "cc1 failed",
        "err",
      );
      setAsmMeter("error");
      setAsmStderr(result.rawStderr);
      return;
    }

    // Success — push the asm into the palette view.
    const asmText = result.asm ?? "";
    setAsmContent(asmText);
    const lineCount = asmText.split("\n").length;
    setAsmStatus(
      `${fname} → ${lineCount} lines of m68k assembly in ${result.durationMs.toFixed(0)}ms`,
      "ok",
    );
    setAsmMeter(`${result.durationMs.toFixed(0)}ms · ${lineCount}L`);
    // Warnings are still surfaced — non-empty stderr reveals the block.
    setAsmStderr(result.rawStderr);
  }

  const schedule = (): void => {
    if (!isAsmPaletteOpen()) return;
    if (asmDebounceTimer) clearTimeout(asmDebounceTimer);
    asmDebounceTimer = setTimeout(() => {
      asmDebounceTimer = null;
      void runAsmCompile();
    }, ASM_DEBOUNCE_MS);
  };

  // Palette open: kick off an immediate (no-debounce) compile so the
  // viewer doesn't sit empty for 500 ms after the user clicks the
  // button. The palette is fresh state on each open (the close handler
  // destroys the CM view), so we always run.
  onAsmPaletteOpen(() => {
    if (!isCSource(deps.current.filename)) {
      setAsmStatus(
        `${deps.current.filename} isn't a C source — switch to a .c tab to compile.`,
        "info",
      );
      return;
    }
    void runAsmCompile();
  });

  return schedule;
}
