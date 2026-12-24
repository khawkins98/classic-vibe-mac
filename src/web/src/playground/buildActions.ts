/**
 * buildActions.ts — the Build and Build & Run buttons: compile, package,
 * then download or hot-load into the emulator, reporting each phase.
 */

import type { EditorView } from "@codemirror/view";
import { SAMPLE_PROJECTS, findProject, type SampleProject } from "./types";
import { bundledAssetProjectId } from "./persistenceCore";
import { headlineDiagnostic, loadBuildPipeline, runBuild } from "./projectBuild";
import { macVolumeName } from "./macRoman.mjs";
import { formatBytes, setStatus } from "./playgroundShell";
import { dispatchBuildPhase } from "./buildProgressWindow";
import { showTryThisNext } from "./tryThisNextCard";
import type { ExtraFile } from "./hfs-patcher";
import {
  showBuildExplainer,
  showBuildExplainerIfFirstTime,
  type BuildExplainContext,
} from "./build-explainer";

/** Callback the playground invokes after a successful Build & Run to swap
 *  the secondary disk and reboot the Mac. main.ts wires this to the
 *  EmulatorHandle's `boot` method. Returning a Promise lets the
 *  playground show a spinner until the new boot is fully ready. */
export type HotLoadCallback = (opts: {
  bytes: Uint8Array;
  /** Volume name as the Mac will see it on the desktop. */
  volumeName: string;
}) => Promise<void>;

export interface BuildActionsDeps {
  rootEl: HTMLElement;
  statusEl: HTMLElement;
  baseUrl: string;
  view: EditorView;
  hotLoad?: HotLoadCallback;
  current: { readonly project: string; readonly filename: string };
  getProject(): SampleProject;
  flushSave(): Promise<boolean>;
  switchTo(projectId: string, file: string): Promise<boolean>;
}

export function mountBuildActions(deps: BuildActionsDeps): void {
  const { rootEl, statusEl, baseUrl, view, hotLoad, current } = deps;
  const buildBtn = rootEl.querySelector<HTMLButtonElement>("#cvm-pg-build")!;
  const buildRunBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-buildrun",
  )!;
  const whatBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-whatjusthappened",
  )!;
  // Last Build & Run context; populated after every successful hot-load.
  let lastBuildCtx: BuildExplainContext | null = null;

  // Single shared in-flight guard for Build and Build & Run. It must be
  // claimed synchronously at the top of each handler, before the first
  // `await flushSave()`: otherwise a fast double-click (or Build followed
  // by Build & Run) starts two builds concurrently, because the buttons
  // were only disabled after that await. Overlapping builds race on the
  // shared wasm toolchain / emulator reboot, and the first build's
  // `finally` re-enabled the buttons while the second was still running.
  let buildInFlight = false;
  // The last thing a build wrote to the status line, so switching projects
  // can clear a stale result without wiping messages from elsewhere.
  let lastStatus = "";
  const showStatus = (message: string, kind: Parameters<typeof setStatus>[2]): void => {
    setStatus(statusEl, message, kind);
    lastStatus = statusEl.textContent ?? "";
  };
  window.addEventListener("cvm:project-changed", () => {
    if (!buildInFlight && lastStatus && statusEl.textContent === lastStatus) showStatus("", "info");
  });

  buildBtn.addEventListener("click", async () => {
    if (buildInFlight) return;
    buildInFlight = true;
    buildBtn.disabled = true;
    buildRunBtn.disabled = true;
    try {
      await runBuildOnly();
    } catch (e) {
      // flushSave() (IDB write) can reject before runBuildOnly's own try.
      showStatus(`Build error: ${(e as Error).message}`, "err");
    } finally {
      buildInFlight = false;
      buildBtn.disabled = false;
      buildRunBtn.disabled = false;
    }
  });

  async function runBuildOnly(): Promise<void> {
    await deps.flushSave();
    const proj = deps.getProject();

    showStatus("Compiling…", "info");
    dispatchBuildPhase({
      phase: "preparing",
      title: `Building ${proj.label}…`,
    });

    try {
      dispatchBuildPhase({ phase: "compiling" });
      const result = await runBuild(baseUrl, proj, view, current.filename);
      if (result.ok) {
        const stampedName = withBuildTimestamp(proj.outputName);
        dispatchBuildPhase({ phase: "packaging" });
        showStatus(`Built ${stampedName} (${formatBytes(result.bytes!.length)}) in ${result.totalMs.toFixed(0)}ms — downloading.`,
          "ok",
        );
        (await loadBuildPipeline()).triggerDownload(result.bytes!, stampedName);
        dispatchBuildPhase({ phase: "done" });
      } else {
        const first = headlineDiagnostic(result.diagnostics);
        const msg = first
          ? `${first.severity}: ${first.message} (${first.file}:${first.line})`
          : "Build failed (no diagnostics)";
        showStatus(msg, "err");
        dispatchBuildPhase({ phase: "error", message: msg });
      }
    } catch (e) {
      const msg = (e as Error).message;
      showStatus(`Build error: ${msg}`, "err");
      dispatchBuildPhase({ phase: "error", message: msg });
    }
  }

  // Build & Run: same Phase 2 build pipeline, but instead of a download,
  // we patch the empty HFS template with the freshly-compiled MacBinary
  // and hand it to the emulator's boot() path.
  buildRunBtn.addEventListener("click", async () => {
    if (!hotLoad) {
      showStatus("Build & Run isn't wired in this build (no emulator).",
        "err",
      );
      return;
    }
    if (buildInFlight) return;
    // Claim the lock and disable BOTH build buttons synchronously, before
    // the first await; re-enable in the finally. Quick double-clicks
    // otherwise queue resets that race with worker spawning.
    buildInFlight = true;
    buildBtn.disabled = true;
    buildRunBtn.disabled = true;
    rootEl.setAttribute("data-rebooting", "");
    const releaseBuildLock = () => {
      buildInFlight = false;
      buildBtn.disabled = false;
      buildRunBtn.disabled = false;
      rootEl.removeAttribute("data-rebooting");
    };
    try {
      await deps.flushSave();
    } catch (e) {
      releaseBuildLock();
      showStatus(`Build & Run error: ${(e as Error).message}`, "err");
      return;
    }
    const proj = deps.getProject();
    const tStart = performance.now();
    showStatus("Compiling…", "info");
    dispatchBuildPhase({
      phase: "preparing",
      title: `Building ${proj.label}…`,
    });

    try {
      dispatchBuildPhase({ phase: "compiling" });
      const result = await runBuild(baseUrl, proj, view, current.filename);
      if (!result.ok) {
        const first = headlineDiagnostic(result.diagnostics);
        const msg = first
          ? `${first.severity}: ${first.message} (${first.file}:${first.line})`
          : "Build failed (no diagnostics)";
        showStatus(msg, "err");
        dispatchBuildPhase({ phase: "error", message: msg });
        return;
      }
      const buildMs = performance.now() - tStart;
      dispatchBuildPhase({ phase: "packaging" });
      showStatus(`Built in ${buildMs.toFixed(0)}ms — patching disk…`,
        "info",
      );
      // Fetch the empty HFS template and patch it with the new binary.
      // We name the file inside the volume after the project's
      // outputName minus the .bin extension so the Finder shows,
      // e.g., "Reader" / "MacWeather", and we rename the *volume*
      // after the project's display label so the disk on the
      // desktop is also project-specific — closes cv-mac #220
      // ("the mounted disk is generically named 'Apps'"). HFS caps
      // volume names at 27 bytes; truncate defensively if a future
      // project's label exceeds it.
      const fname = proj.outputName.replace(/\.bin$/i, "");
      const volName = macVolumeName(proj.label, fname);
      const tmplResp = await fetch(`${baseUrl}playground/empty-secondary.dsk`);
      if (!tmplResp.ok) {
        throw new Error(
          `empty-secondary.dsk fetch failed: HTTP ${tmplResp.status}`,
        );
      }
      const tmplBytes = new Uint8Array(await tmplResp.arrayBuffer());

      // ★★★★★★ tier: fetch any binary resource files declared in
      // `proj.binaryAssets` and pass them through to the patcher's
      // `extraFiles` with the resource fork populated (#251 infra +
      // #233 6-star tier first consumer).
      //
      // Naming convention: a host-side `icons.rsrc.bin` file becomes
      // an on-disk Mac file named `Icons` (the `.rsrc.bin` suffix is
      // dropped — `.rsrc` indicates "this is a resource-fork-only file"
      // and `.bin` is the host-filesystem-format marker; classic Mac
      // doesn't see either). The app opens it via `OpenResFile("Icons")`.
      const extraFiles: ExtraFile[] = [];
      const assetDir = bundledAssetProjectId(proj, SAMPLE_PROJECTS);
      for (const assetPath of proj.binaryAssets ?? []) {
        const r = await fetch(
          `${baseUrl}sample-projects/${assetDir}/${assetPath}`,
        );
        if (!r.ok) {
          throw new Error(
            `${assetDir}/${assetPath} fetch failed: HTTP ${r.status}`,
          );
        }
        const bytes = new Uint8Array(await r.arrayBuffer());
        // Strip the .rsrc.bin suffix so the file appears as a clean
        // name on the Mac desktop. "icons.rsrc.bin" → "Icons".
        const macName = assetPath
          .replace(/\.rsrc\.bin$/i, "")
          .replace(/^./, (c) => c.toUpperCase());
        extraFiles.push({
          filename: macName,
          type: 0x72737263, // 'rsrc'
          creator: 0x52534544, // 'RSED' (ResEdit) — generic
          dataFork: new Uint8Array(),
          resourceFork: bytes,
        });
      }

      // The empty-secondary.dsk template's catalog leaf node was
      // sized for "one app per disk" (plus an Icon\r file). Adding
      // any extraFile beyond that overflows the leaf — see error
      // text in hfs-patcher.ts:appendCatalogLeafRecord. Until the
      // template gets a multi-leaf catalog, projects with
      // binaryAssets skip the custom floppy icon (#244 chrome) so
      // the leaf has room for the asset file's record. Visual loss
      // is acceptable; the feature payoff is the whole point of
      // the 6-star tier.
      const installIcon = extraFiles.length === 0;
      const { patchEmptyVolumeWithBinary } = await loadBuildPipeline();
      const patched = patchEmptyVolumeWithBinary({
        templateBytes: tmplBytes,
        macBinary: result.bytes!,
        filename: fname,
        volumeName: volName,
        installCustomFloppyIcon: installIcon,
        extraFiles: extraFiles.length > 0 ? extraFiles : undefined,
      });
      showStatus("Mounting disk…", "info");
      dispatchBuildPhase({ phase: "mounting" });
      // Hand to emulator reboot — main.ts wired this up.
      dispatchBuildPhase({ phase: "booting" });
      await hotLoad({ bytes: patched, volumeName: volName });
      const totalMs = performance.now() - tStart;
      dispatchBuildPhase({ phase: "done" });
      // Surface a "Try this next" card if the project has prompts curated.
      // Skipped silently when tryNext is absent — most samples don't ship
      // prompts yet. See playground/types.ts for the curation guide.
      const proj2 = findProject(current.project);
      if (proj2) {
        showTryThisNext(proj2, {
          onJump: (file, line) => {
            const targetFile = file ?? current.filename;
            const navigate = async () => {
              if (targetFile !== current.filename) {
                await deps.switchTo(current.project, targetFile);
              }
              if (line && Number.isFinite(line) && line > 0) {
                // doc.line() throws RangeError past the last line (e.g. a
                // curated tryNext line number after the user trimmed the
                // file); clamp so the jump lands on the last line instead
                // of an unhandled rejection from the voided promise.
                const ln = view.state.doc.line(
                  Math.min(Math.floor(line), view.state.doc.lines),
                );
                view.dispatch({
                  selection: { anchor: ln.from, head: ln.from },
                  scrollIntoView: true,
                });
                view.focus();
              }
            };
            void navigate();
          },
        });
      }
      // Surface the binary size alongside the wall time. The Build-only
      // path already does this via formatBytes(); Build & Run was
      // silent on size. Useful for "is my last edit smaller / bigger
      // than before?" diagnostic glances.
      showStatus(`Done in ${totalMs.toFixed(0)}ms (${formatBytes(result.bytes!.length)}) — your app opens by itself once the Mac starts. It's on the "${volName}" disk.`,
        "ok",
      );

      // Populate the build context for the explainer modal.
      lastBuildCtx = {
        appName: fname,
        totalMs,
        volumeName: volName,
      };
      // Unhide the "What just happened?" button — only after a real hot-load.
      whatBtn.hidden = false;

      // Only auto-scroll if the first-time explainer won't show.
      // Both competing for focus at the same time creates a confusing UX.
      const willShowModal = !(() => {
        try { return !!localStorage.getItem("cvm.buildExplainerSeen"); } catch { return false; }
      })();
      if (willShowModal) {
        showBuildExplainerIfFirstTime(lastBuildCtx, buildRunBtn);
      } else {
        // Smooth-scroll the page back up to the emulator window so the
        // user sees the boot. The Mac window has id="emulator"; if the
        // user has scrolled down to the editor, this brings them back.
        const emWin = document.getElementById("emulator");
        if (emWin) {
          emWin.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }
    } catch (e) {
      const msg = (e as Error).message;
      showStatus(`Build & Run error: ${msg}`, "err");
      dispatchBuildPhase({ phase: "error", message: msg });
    } finally {
      releaseBuildLock();
    }
  });

  // "What just happened?" — re-opens the explainer any time after a hot-load.
  whatBtn.addEventListener("click", () => {
    if (lastBuildCtx) showBuildExplainer(lastBuildCtx, whatBtn);
  });
}

// Insert a YYYYMMDD-HHMM stamp before the extension so successive
// downloads of the same project don't collide in the user's Downloads
// folder. Local time (not UTC) so the stamp matches the user's wall
// clock — they're using it as an "is this the one I just built?" check.
function withBuildTimestamp(name: string): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const dot = name.lastIndexOf(".");
  return dot < 0 ? `${name}-${stamp}` : `${name.slice(0, dot)}-${stamp}${name.slice(dot)}`;
}
