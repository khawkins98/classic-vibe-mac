/**
 * projectBuild.ts — turns the open project into a MacBinary.
 *
 * Owns the two build paths (C only, and C + Rez), the in-memory C build
 * cache and the per-session build stats. The heavy toolchain code sits
 * behind `loadBuildPipeline()`, a lazily-loaded chunk. Callers (the Build
 * and Build & Run buttons) live in buildActions.ts.
 */

import type { EditorView } from "@codemirror/view";
import { getOptLevel } from "../settings";
import {
  SAMPLE_PROJECTS,
  TOOLCHAIN_VERSION,
  type SampleProject,
} from "./types";
import { bundledAssetProjectId } from "./persistenceCore";
import type { Diagnostic } from "./preprocessor";
import { readOrSeedFile } from "./persistence";
import { consumeFetchMs } from "./fetchStats";
import { setEditorDiagnostics } from "./error-markers";

// Build pipeline (cc1 driver, Rez, HFS patcher, fork splicers) is only
// needed once the user builds, so it lives in its own lazily-loaded
// chunk. The module loader memoises the import; repeat calls are cheap.
// If the tab outlived a redeploy, the old hashed chunk 404s; say so
// plainly instead of surfacing "Failed to fetch dynamically imported module".
export const loadBuildPipeline = () =>
  import("./buildPipeline").catch((err) => {
    throw new Error(
      `Couldn't load the build tools — the playground may have been updated since this tab opened. Reload the page and try again. (${err instanceof Error ? err.message : String(err)})`,
    );
  });

/** Strip MEMFS / temp paths so diagnostic file matches the editor's
 *  bare filename. cc1 reports e.g. `/tmp/hello.c`; the editor knows
 *  it as `hello.c`. */
function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i === -1 ? path : path.slice(i + 1);
}

/**
 * Forward a structured diagnostic to the Output Build log as a
 * clickable line (wired in main.ts). The build log dispatches a
 * cvm:jump-to-source event when clicked; the editor listens for that
 * event below and switches the open file + moves the cursor.
 */
function postBuildLogDiagnostic(d: {
  file: string;
  line: number;
  column: number;
  severity: "error" | "warning";
  message: string;
}): void {
  window.dispatchEvent(
    new CustomEvent("cvm:buildlog-diagnostic", {
      detail: { ...d, file: basename(d.file) },
    }),
  );
}

export interface BuildOutcome {
  ok: boolean;
  bytes?: Uint8Array;
  totalMs: number;
  diagnostics: { file: string; line: number; column: number; message: string; severity: "error" | "warning" }[];
}

/**
 * The Build pipeline, end-to-end. Takes the live view so
 * it can compile unsaved edits and mark diagnostics in place.
 *
 * Two flavours depending on the project shape:
 *
 *   • Splice path (`rezFile` non-null) — the existing `.r`-driven flow
 *     used by reader / macweather / hello-mac. CI builds a `.code.bin`
 *     with the m68k CODE/DATA/RELA from the project's `.c` source;
 *     the playground recompiles the `.r` resource fork in-browser via
 *     wasm-rez and splices it on top.
 *
 *       user buffer (IDB) ── preprocessor.ts ──> flat source
 *       flat source ────── rez.ts ──────────> resource fork bytes
 *       rsrc fork + .code.bin ── build.ts ───> spliced MacBinary
 *
 *   • In-browser C path (`rezFile === null`) — the wasm-hello flow
 *     (cv-mac #64 / wasm-retro-cc #15). The whole pipeline runs
 *     client-side: cc1 → as → ld → Elf2Mac produces a complete
 *     MacBinary II APPL directly from the user's `.c` source. No
 *     CI artefact involved.
 *
 *       user buffer ── compileToBin (cc1 → as → ld → Elf2Mac) ──> MacBinary
 *
 * Returns the resulting bytes on success, or a structured error
 * otherwise. The caller renders whichever applies.
 */
export async function runBuild(
  baseUrl: string,
  proj: SampleProject,
  view: EditorView,
  activeFile: string,
): Promise<BuildOutcome> {
  // Two build paths:
  //   rezFile == null → A: in-browser C only (cc1 → as → ld → Elf2Mac)
  //   rezFile != null → B: in-browser C + in-browser Rez, splice forks
  //
  // Path C (CI-precompiled .code.bin + in-browser Rez splice) was the
  // original Phase 2 design; retired in #117 when the splice-path
  // projects (reader / macweather / hello-mac) were removed from the
  // picker. Removed for real in a follow-up to #125.
  //
  // A `.r` file the user added to a C-only sample counts too.
  const rezFile = proj.rezFile ?? proj.files.find((f) => /\.r$/i.test(f)) ?? null;
  const result =
    rezFile === null
      ? await runBuildInBrowserC(baseUrl, proj, view, activeFile)
      : await runBuildMixedCAndR(baseUrl, { ...proj, rezFile }, view, activeFile);
  if (!result.bytes) return result;
  // Set here, not in the C path, whose cached binaries projects can share.
  const { setCreator } = await loadBuildPipeline();
  return { ...result, bytes: setCreator(result.bytes, proj.appCreator) };
}

/** The diagnostic to show in a one-line status: the first error, since
 *  warnings that didn't stop the build can come before it. */
export function headlineDiagnostic(
  diagnostics: BuildOutcome["diagnostics"],
): BuildOutcome["diagnostics"][number] | undefined {
  return diagnostics.find((d) => d.severity === "error") ?? diagnostics[0];
}

/**
 * Build path B (cv-mac #100 Phase B): in-browser C *and* in-browser
 * Rez. Used by projects with `rezFile !== null` and `precompiledName ===
 * null` — the user authors both the .c sources AND the .r resources,
 * and everything compiles client-side. Composes two existing pipelines:
 *
 *   1. {@link runBuildInBrowserC} compiles all .c files and splices a
 *      default SIZE resource — this gives us a complete MacBinary with
 *      libretrocrt's runtime resources (RELA, SIZE, CODE 0..N) intact.
 *   2. The Rez stage (same as the C-path) compiles the user's .r
 *      against the bundled RIncludes, producing a resource fork.
 *   3. spliceResourceFork merges the rez fork OVER the C-built fork —
 *      user-authored resources (WIND, MENU, DLOG, STR#, BNDL, ...) win
 *      on (type, id) collision; libretrocrt's RELA/SIZE/CODE survive
 *      unless the user explicitly redeclares them.
 *
 * The user's .r MAY include its own `data 'SIZE' (-1, ...)` to override
 * the default heap allocation; Rez user-wins semantics let it through.
 */
async function runBuildMixedCAndR(
  baseUrl: string,
  proj: SampleProject,
  view: EditorView,
  activeFile: string,
): Promise<BuildOutcome> {
  const t0 = performance.now();

  // Step 1: compile the C side via Phase A's pipeline. This returns a
  // complete MacBinary with default-SIZE-spliced resource fork — what
  // we want as the base for further splicing.
  const cResult = await runBuildInBrowserC(baseUrl, proj, view, activeFile);
  if (!cResult.ok || !cResult.bytes) return cResult;

  // Step 2: compile the user's .r. Same flow as the precompiled-data-
  // fork splice path (createVfs → preprocess → compile → resourceFork).
  if (!proj.rezFile) {
    return cResult; // unreachable: caller guards rezFile !== null
  }
  const topSource = await readOrSeedFile(baseUrl, proj.id, proj.rezFile);
  const {
    createVfs,
    preprocess,
    mapDiagnosticsToSource,
    unmappableTextWarnings,
    compile,
    spliceResourceFork,
  } = await loadBuildPipeline();
  const vfs = createVfs(baseUrl, proj.id);
  await vfs.prefetch(proj.id, proj.files);
  const pp = preprocess(topSource, proj.rezFile, vfs, {
    Rez: "1", DeRez: "0", true: "1", false: "0", TRUE: "1", FALSE: "0",
  });
  // Keep the C warnings: each call replaces every marker in the editor.
  const ownDiags = [
    ...unmappableTextWarnings([{ filename: proj.rezFile, content: topSource }]),
    ...pp.diagnostics,
  ];
  const soFar = [...cResult.diagnostics, ...ownDiags];
  setEditorDiagnostics(view, soFar, activeFile);
  for (const d of ownDiags) postBuildLogDiagnostic(d);
  if (pp.diagnostics.some((d) => d.severity === "error")) {
    return {
      ok: false,
      totalMs: performance.now() - t0,
      diagnostics: soFar,
    };
  }
  const rez = await compile(baseUrl, pp.output, proj.rezFile);
  const rezDiags = mapDiagnosticsToSource(rez.diagnostics, pp.lineMap);
  const allDiags = [...soFar, ...rezDiags];
  setEditorDiagnostics(view, allDiags, activeFile);
  // Only post rez's own diagnostics (we already posted pp's above).
  for (const d of rezDiags) postBuildLogDiagnostic(d);
  if (!rez.ok || !rez.resourceFork) {
    return { ok: false, totalMs: performance.now() - t0, diagnostics: allDiags };
  }

  // Step 3a: pre-merge the user's wasm-rez output with any
  // precompiledForkAssets (#280 Path B Phase 2B). User's .r-compiled
  // fork wins on (type, id) collision; prebuilt forks fill the rest.
  // No-op when the project declares no precompiledForkAssets.
  const userFork = await mergeUserForkWithPrecompiledAssets(
    baseUrl, proj, rez.resourceFork,
  );

  // Step 3b: splice the merged user fork onto the C-built MacBinary.
  // spliceResourceFork merges (user-wins on collision), so RELA / SIZE /
  // CODE from libretrocrt survive unless the user explicitly overrode
  // them in their .r.
  const finalBin = spliceResourceFork({
    dataForkBin: cResult.bytes,
    resourceFork: userFork,
  });

  // Identity stamp for the mixed build, mirroring runBuildInBrowserC.
  const copy = new Uint8Array(finalBin.byteLength);
  copy.set(finalBin);
  const sha = await crypto.subtle.digest("SHA-256", copy);
  const shaHex = Array.from(new Uint8Array(sha))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  console.info(
    `[build-c+r] ${proj.id}: ${finalBin.byteLength}B  sha256=${shaHex.slice(0, 16)}…  ` +
      `(c=${cResult.totalMs.toFixed(0)}ms, total=${(performance.now() - t0).toFixed(0)}ms)`,
  );

  return {
    ok: true,
    bytes: finalBin,
    totalMs: performance.now() - t0,
    diagnostics: allDiags,
  };
}

/**
 * Pre-merge the user's compiled resource fork with any pre-built forks
 * declared via `SampleProject.precompiledForkAssets` (#280 Path B).
 * `userFork` is the user's wasm-rez output (or the default SIZE-only
 * fork on Path A); `precompiledForkAssets` are fetched as bytes and
 * merged in. First-fork-wins so the user's .r source overrides
 * upstream prebuilt resources.
 *
 * Returns `userFork` unchanged if the project has no precompiledForkAssets,
 * so this is a no-op for samples that don't opt in.
 */
async function mergeUserForkWithPrecompiledAssets(
  baseUrl: string,
  proj: SampleProject,
  userFork: Uint8Array,
): Promise<Uint8Array> {
  const assets = proj.precompiledForkAssets ?? [];
  if (assets.length === 0) return userFork;
  const assetDir = bundledAssetProjectId(proj, SAMPLE_PROJECTS);
  const prebuilt: Uint8Array[] = [];
  for (const path of assets) {
    const url = `${baseUrl}sample-projects/${assetDir}/${path}`;
    const r = await fetch(url);
    if (!r.ok) {
      throw new Error(
        `precompiledForkAsset ${assetDir}/${path} fetch failed: HTTP ${r.status}`,
      );
    }
    prebuilt.push(new Uint8Array(await r.arrayBuffer()));
  }
  // First-fork wins: userFork (.r-compiled) overrides; prebuilt forks
  // fill in the rest.
  const { mergeResourceForks } = await loadBuildPipeline();
  return mergeResourceForks([userFork, ...prebuilt]);
}

/**
 * Build via the in-browser C toolchain (cv-mac #64). Used by projects
 * with `rezFile === null`. The active editor buffer wins for the
 * primary `.c` (so users see their edits compile live); other project
 * files are read from IDB to support sibling `#include`s.
 *
 * Diagnostic remap: cc1 reports errors as `<sourceName>:line:col: error: msg`,
 * which we already parse in cc1.ts. The editor's lint markers consume
 * the same `Diagnostic` shape the splice path uses.
 */
async function runBuildInBrowserC(
  baseUrl: string,
  proj: SampleProject,
  view: EditorView,
  activeFile: string,
): Promise<BuildOutcome> {
  const t0 = performance.now();

  // Primary C source — first `.c` in the project's file list. Used as
  // the diagnostics-labelling default; cc1 errors on a different file
  // get tagged with that file's name (per-source parsing in cc1.ts).
  const cFile = proj.files.find((f) => /\.c$/i.test(f));
  if (!cFile) {
    return {
      ok: false,
      totalMs: performance.now() - t0,
      diagnostics: [
        {
          file: proj.files[0] ?? "(none)",
          line: 1,
          column: 1,
          severity: "error",
          message:
            `Project ${proj.id} has no .c file — can't run the in-browser ` +
            `C toolchain. Add a .c to the project, or set rezFile to use ` +
            `the splice path instead.`,
        },
      ],
    };
  }

  // Gather every .c and .h in the project. .c files all get compiled
  // (cv-mac #100 Phase A — multi-file support); .h files are co-mounted
  // into MEMFS for #include resolution. Active editor buffer wins over
  // IDB for whichever file is currently open.
  const activeDoc = view.state.doc;
  const sources: Array<{ filename: string; content: string }> = [];
  for (const f of proj.files) {
    if (!/\.(c|h)$/i.test(f)) continue;
    try {
      sources.push({
        filename: f,
        content:
          activeFile === f
            ? activeDoc.toString()
            : await readOrSeedFile(baseUrl, proj.id, f),
      });
    } catch {
      // Unreadable source — cc1 will surface the resulting "No such file"
      // if the omission breaks the compile.
    }
  }

  // Cache check: if the same set of source contents at the same opt
  // level was just compiled, reuse the cached final bin. This makes
  // back-to-back Build & Run clicks instant when nothing has changed,
  // and lets Path B's .r-only edit cycle skip cc1 entirely —
  // runBuildMixedCAndR calls us under the hood, so a user who only
  // edits the .r fork gets the cached C binary served straight back.
  const cacheKey = await computeCBuildCacheKey(sources, getOptLevel());
  const cached = cBuildCache.get(cacheKey);
  if (cached) {
    console.info(
      `[build-c] cache hit ${cFile}: ${cached.bytes.byteLength}B ` +
        `(skipped cc1+as+ld+Elf2Mac; saved ~${cached.savedMs}ms)`,
    );
    recordBuild({ cacheHit: true, ms: cached.savedMs });
    setEditorDiagnostics(view, cached.diagnostics, activeFile);
    for (const d of cached.diagnostics) postBuildLogDiagnostic(d);
    return {
      ok: true,
      bytes: cached.bytes,
      totalMs: performance.now() - t0,
      diagnostics: cached.diagnostics,
    };
  }

  // Compile through the backend abstraction (cv-mac #100 Phase C).
  // Today there's exactly one backend (retro68-68k); future PowerPC /
  // other-target backends register additional entries in toolchain.ts
  // and the IDE picks one via the project's preferred id (or the
  // default). No call-site change needed when adding backends.
  const {
    getToolchain,
    DEFAULT_TOOLCHAIN_ID,
    makeRetro68DefaultSizeFork,
    spliceResourceFork,
  } = await loadBuildPipeline();
  const toolchain = getToolchain(DEFAULT_TOOLCHAIN_ID, baseUrl);
  const r = await toolchain.compile({
    sources,
    primaryName: cFile,
    optLevel: getOptLevel(),
  });
  setEditorDiagnostics(view, r.diagnostics, activeFile);
  // Forward every diagnostic to the Output Build log as a clickable
  // line. Warnings show up too — they're often the most useful thing
  // to surface for "your build succeeded but there's an issue".
  for (const d of r.diagnostics) {
    postBuildLogDiagnostic(d);
  }

  if (!r.ok || !r.bin) {
    return {
      ok: false,
      totalMs: r.totalMs,
      diagnostics: r.diagnostics.length
        ? r.diagnostics
        : [
            {
              file: cFile,
              line: 1,
              column: 1,
              severity: "error",
              message: `In-browser build failed at stage ${r.failedStage ?? "?"}`,
            },
          ],
    };
  }

  // Splice a default `SIZE` resource (-1) onto the wasm-built binary's
  // resource fork. Without it, the Process Manager gives the app a tiny
  // default heap and libretrocrt's `Retro68Relocate` faults during
  // startup with a type-3 illegal-instruction dialog — verified on
  // deployed Pages with `int main(){ return 0; }`. The 10-byte default
  // (1 MB preferred + minimum, flags 0x0080) matches the Retro68
  // reference binary `hello-toolbox-retro68.bin`. See cv-mac LEARNINGS
  // "2026-05-15 — Missing SIZE resource crashes libretrocrt startup
  // with type-3".
  //
  // Then merge in any precompiledForkAssets (#280 Path B Phase 2B):
  // pre-built resource forks shipped with this project for vendored
  // apps that hardcode resource lookups against their own fork. Default
  // SIZE wins on collision; prebuilt forks fill the rest.
  const sizeFork = makeRetro68DefaultSizeFork();
  const userFork = await mergeUserForkWithPrecompiledAssets(baseUrl, proj, sizeFork);
  const finalBin = spliceResourceFork({
    dataForkBin: r.bin,
    resourceFork: userFork,
  });

  // Identity stamp for every in-browser build. Mirrors the
  // `[prebuilt-demo] ...` line from the static-bin path. Lets us
  // confirm at a glance "did this Build click actually produce a
  // different binary?" without downloading and shasumming locally —
  // particularly useful when debugging service-worker cache hits or
  // wasm-toolchain regressions.
  // Copy into a fresh ArrayBuffer-backed Uint8Array for SubtleCrypto.
  // The cc1 bridge's bin may be backed by an Emscripten-allocated
  // SharedArrayBuffer / WASM heap; SubtleCrypto.digest is typed to
  // accept only ArrayBuffer-backed BufferSource. Hash the
  // SIZE-spliced final bin (what we hand the emulator), not the raw
  // pipeline output — same as the prebuilt-demo path does.
  const copy = new Uint8Array(finalBin.byteLength);
  copy.set(finalBin);
  const buf = await crypto.subtle.digest("SHA-256", copy);
  const shaHex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  console.info(
    `[build-c] ${proj.id}/${cFile}: ${finalBin.byteLength}B  ` +
      `sha256=${shaHex.slice(0, 16)}…  ` +
      `cc1=${r.stages?.cc1Ms.toFixed(0)}ms ` +
      `as=${r.stages?.asMs.toFixed(0)}ms ` +
      `ld=${r.stages?.ldMs.toFixed(0)}ms ` +
      `elf2mac=${r.stages?.elf2macMs.toFixed(0)}ms`,
  );

  // Cache the (sources, opt-level) → final-bin mapping. A subsequent
  // identical-source build short-circuits the entire compileToBin
  // chain (~1-2s on a warm cache, the dominant cost of Build & Run).
  cBuildCache.set(cacheKey, {
    bytes: finalBin,
    diagnostics: r.diagnostics,
    savedMs: r.totalMs,
  });
  cBuildCacheTrim();
  recordBuild({ cacheHit: false, ms: r.totalMs });

  return {
    ok: true,
    bytes: finalBin,
    totalMs: performance.now() - t0,
    diagnostics: r.diagnostics,
  };
}

// ── In-memory build-artefact cache (C side) ────────────────────────────
//
// Keyed on TOOLCHAIN_VERSION + opt level + a SHA-256 of every .c/.h
// source's filename + content. Values are the final SIZE-spliced
// MacBinary bytes + the cc1 diagnostics from that compile.
//
// Bounded to MAX_ENTRIES via simple insertion-order eviction (Map's
// iteration order is insertion order; oldest goes first). For a
// single-tab session with at most ~15 samples + the user typing edits,
// memory is bounded by ~15 × ~20 KB = 300 KB.
interface CBuildCacheEntry {
  bytes: Uint8Array;
  diagnostics: Diagnostic[];
  /** Wall-time the cached compile took. Surfaces in the cache-hit log
   *  line so the user sees roughly how much was skipped. */
  savedMs: number;
}
const cBuildCache = new Map<string, CBuildCacheEntry>();
const CACHE_MAX_ENTRIES = 16;

function cBuildCacheTrim(): void {
  while (cBuildCache.size > CACHE_MAX_ENTRIES) {
    const oldest = cBuildCache.keys().next().value;
    if (oldest === undefined) break;
    cBuildCache.delete(oldest);
  }
}

// ── Cumulative session build stats ─────────────────────────────────────
//
// Per-build telemetry surfaces in `[build-c]` lines (per-stage timings).
// This little accumulator adds a per-session summary so the user can
// see how the cache is paying off over a long debug session.
//
// Emitted as `[cvm-stats]` after each build. The build log proxy
// in main.ts mirrors anything starting with that prefix into the
// Output panel.
const sessionStats = {
  builds: 0,         // total Build/Build & Run invocations (cache hit or miss)
  cacheHits: 0,      // builds short-circuited by cBuildCache
  totalCompileMs: 0, // wall-time of actual compileToBin calls (misses only)
  totalSavedMs: 0,   // cumulative ms skipped via cache hits
  totalFetchMs: 0,   // cumulative ms in sysroot/tool/RIncludes network fetches
};

function recordBuild(opts: { cacheHit: boolean; ms: number }): void {
  sessionStats.builds += 1;
  // Drain the fetch accumulator regardless of cache hit — even cache
  // hits may have paid first-touch sysroot/tool fetches that we want
  // to attribute correctly. `opts.ms` is wall-time of the build call;
  // fetch time is *inside* it for a cold session, so we report fetch
  // time alongside compile time rather than double-counting.
  sessionStats.totalFetchMs += consumeFetchMs();
  if (opts.cacheHit) {
    sessionStats.cacheHits += 1;
    sessionStats.totalSavedMs += opts.ms;
  } else {
    sessionStats.totalCompileMs += opts.ms;
  }
  // Compact summary — fits on one console line.
  const totalSeconds = (sessionStats.totalCompileMs / 1000).toFixed(1);
  const savedSeconds = (sessionStats.totalSavedMs / 1000).toFixed(1);
  const fetchSeconds = (sessionStats.totalFetchMs / 1000).toFixed(1);
  const avgMs =
    sessionStats.builds - sessionStats.cacheHits > 0
      ? Math.round(
          sessionStats.totalCompileMs /
            (sessionStats.builds - sessionStats.cacheHits),
        )
      : 0;
  console.info(
    `[cvm-stats] session: ${sessionStats.builds} build${
      sessionStats.builds === 1 ? "" : "s"
    }, ${totalSeconds}s compiling (avg ${avgMs}ms), ${fetchSeconds}s fetching resources, ${
      sessionStats.cacheHits
    } cache hit${sessionStats.cacheHits === 1 ? "" : "s"} (saved ${savedSeconds}s).`,
  );
}

async function computeCBuildCacheKey(
  sources: Array<{ filename: string; content: string }>,
  optLevel: string,
): Promise<string> {
  // Sort by filename for determinism, then concat name+NUL+content+NUL.
  const sorted = [...sources].sort((a, b) =>
    a.filename.localeCompare(b.filename),
  );
  const parts: string[] = [TOOLCHAIN_VERSION, optLevel];
  for (const s of sorted) {
    parts.push(s.filename, s.content);
  }
  const enc = new TextEncoder();
  const buf = enc.encode(parts.join("\0"));
  const hashBuf = await crypto.subtle.digest("SHA-256", buf);
  const arr = Array.from(new Uint8Array(hashBuf));
  return arr.map((b) => b.toString(16).padStart(2, "0")).join("");
}
