/**
 * Landing page bootstrap.
 *
 * This page IS the page that loads the emulator (per the marketer brief —
 * the landing page and the app surface are the same). On DOMContentLoaded
 * we hand off the `#emulator-canvas-mount` element inside the "Macintosh"
 * window's `.inset` to `startEmulator()`, which renders its own
 * period-styled loader UI and (eventually) the canvas.
 *
 * See ./emulator-loader.ts for the boot lifecycle and ./emulator-config.ts
 * for the typed config.
 */
import { emulatorConfig } from "./emulator-config";
import { startEmulator } from "./emulator-loader";
import {
  BUNDLE_VERSION,
  BUILT_AT,
  TOOLCHAIN_VERSION,
  SAMPLE_PROJECTS,
  findProject,
  setUserProjectsCache,
  type SampleProject,
} from "./playground/types";
import {
  writeFile as persistWriteFile,
  writeUiState as persistWriteUiState,
  readFile as persistReadFile,
  readOrSeedFile,
  getUserProjects,
  addUserProject,
  wouldOverwriteEdits,
  confirmLinkOverwrite,
  loadProjectFiles,
  writeUserFile,
} from "./playground/persistence";
import { UI_FILE, UI_PROJECT } from "./playground/projectSession";

// Identity stamp printed on every page load. Survives in DevTools across
// reloads/navigation, so we can tell at a glance which deploy a user's
// tab is running — invaluable when debugging the wasm toolchain ("does
// your binary match mine?") and post-deploy sanity checks.
// - bundleVersion: hash of the C sample sources (changes on sample edits)
// - toolchainVersion: hash of cc1/as/ld/Elf2Mac + sysroot blobs (changes
//   on toolchain updates — what bundleVersion misses)
// - builtAt: Vite's wall-clock at bundle time
// - loaded: when this tab fetched the JS
// If builtAt is hours stale but loaded is fresh, you're on cached HTML
// pointing at old JS. If toolchainVersion doesn't match the latest deploy,
// your browser is caching old wasm-cc1 assets.
console.info(
  `[cvm] build bundleVersion=${BUNDLE_VERSION} toolchainVersion=${TOOLCHAIN_VERSION} builtAt=${BUILT_AT} loaded=${new Date().toISOString()}`,
);
import { mountPlayground, type PlaygroundHandle } from "./playground/editor";
import { resolveResetSource } from "./playground/persistenceCore";
import { mountIdePanes } from "./idePanes";
import { openProjectPicker } from "./projectPicker";
import {
  importZipFile,
  pickZipFile,
  summariseImport,
} from "./zipImport";
import { setStatus } from "./playground/playgroundShell";
import { openHelp } from "./helpPalette";
import { openToolboxReference } from "./playground/toolbox-reference-window";
import { openAbout } from "./aboutPalette";
import { openPreferences } from "./preferencesPalette";
import { mountMenubar } from "./menubarMenus";
import { openWelcome, maybeShowFirstRunWelcome } from "./welcomePalette";
import {
  openOpenQuickly,
  installOpenQuicklyShortcut,
} from "./openQuicklyPalette";
import { installBuildProgressWindow } from "./playground/buildProgressWindow";
import { explainError } from "./playground/errorExplainer";
import { installActivePaneTracker } from "./activePane";
import { installFullscreenMac } from "./fullscreenMac";

const root = document.getElementById("app");
if (!root) {
  throw new Error("missing #app root element");
}

// Inline rainbow Apple logo. Six horizontal bands clipped to a bitten-apple
// silhouette. Kept inline so the page renders without any asset fetch.
const appleLogoSvg = /* html */ `
  <svg viewBox="0 0 28 32" aria-hidden="true" focusable="false">
    <defs>
      <clipPath id="apple-clip">
        <path d="M19.6 17.1c0-3.6 2.9-5.3 3-5.4-1.6-2.4-4.2-2.7-5.1-2.8-2.2-.2-4.2 1.3-5.3 1.3-1.1 0-2.8-1.3-4.6-1.2-2.3 0-4.5 1.4-5.7 3.4-2.4 4.2-.6 10.5 1.8 13.9 1.2 1.7 2.5 3.5 4.3 3.5 1.7-.1 2.4-1.1 4.5-1.1 2.1 0 2.7 1.1 4.6 1.1 1.9 0 3.1-1.7 4.2-3.4 1.3-2 1.9-3.9 1.9-4-.1 0-3.6-1.4-3.6-5.3zM16.6 6.6c.9-1.1 1.6-2.7 1.4-4.2-1.4.1-3 .9-4 2-.9.9-1.6 2.5-1.4 4 1.5.1 3.1-.7 4-1.8z" />
      </clipPath>
    </defs>
    <g clip-path="url(#apple-clip)">
      <rect x="0" y="0" width="28" height="6" fill="#7DB728" />
      <rect x="0" y="6" width="28" height="6" fill="#F2C418" />
      <rect x="0" y="12" width="28" height="6" fill="#F38B2C" />
      <rect x="0" y="18" width="28" height="6" fill="#E94B3B" />
      <rect x="0" y="24" width="28" height="5" fill="#7E3FA1" />
      <rect x="0" y="29" width="28" height="3" fill="#0080C7" />
    </g>
  </svg>
`;

const today = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
}).format(new Date());

root.innerHTML = /* html */ `
  <div class="menubar" role="navigation" aria-label="Menu bar">
    <button type="button"
            data-menu="apple"
            class="menubar__apple menubar__item--interactive"
            aria-haspopup="menu"
            title="Apple menu">${appleLogoSvg}</button>
    <button type="button"
            data-menu="file"
            class="menubar__item menubar__item--interactive"
            aria-haspopup="menu">File</button>
    <button type="button"
            data-menu="edit"
            class="menubar__item menubar__item--interactive"
            aria-haspopup="menu">Edit</button>
    <button type="button"
            data-menu="view"
            class="menubar__item menubar__item--interactive"
            aria-haspopup="menu">View</button>
    <button type="button"
            data-menu="special"
            class="menubar__item menubar__item--interactive"
            aria-haspopup="menu">Special</button>
    <button type="button"
            data-menu="windows"
            class="menubar__item menubar__item--interactive"
            aria-haspopup="menu">Windows</button>
    <button type="button"
            data-menu="help"
            class="menubar__item menubar__item--interactive"
            aria-haspopup="menu">Help</button>
    <button type="button"
            id="cvm-menubar-version"
            class="menubar__item menubar__item--interactive menubar__item--right"
            title="classic-vibe-mac build ${BUNDLE_VERSION.slice(0, 8)} — click to open About"
            aria-label="Build version">cv-mac ${BUNDLE_VERSION.slice(0, 8)}</button>
    <span class="menubar__item menubar__item--right">${today}</span>
  </div>

  <!-- IDE work surface: four docked WinBox panes (Project / Editor /
       Macintosh / Output). Built dynamically by mountIdePanes() below,
       which constructs each pane as a draggable + resizable + shadeable
       WinBox positioned to tile the viewport. -->
`;

// Build the four docked IDE panes as WinBox windows. This is intentionally
// synchronous so the IDs inside each pane body (#cvm-files-list,
// #cvm-playground, #emulator-canvas-mount, #cvm-output-buildlog, etc.)
// exist by the time the subsequent document.getElementById queries run.
const idePanes = mountIdePanes();

// Wire the Mac OS 8-style build progress window. buildActions.ts dispatches
// `cvm:build-phase` events; this listener owns the WinBox lifecycle.
installBuildProgressWindow();

// "Pause when tab is hidden" lives in the Preferences palette now
// (Edit menu). The emulator-loader subscribes to onPauseWhenHiddenChange
// directly, so no main.ts wiring is required.
const pauseStatus = document.getElementById("cvm-pause-status");

// ── Output panel: Build log capture + tab switching (cv-mac #104 Phase 4) ──
//
// The Build log tab proxies console.info() — anything that looks like a
// cvm build/identity message (prefix `[cvm]`, `[build-c]`, `[build-r]`,
// `[asm]`) gets mirrored into a pre-element in the panel. Original
// console.info is preserved so DevTools still sees everything.
//
// Tabs are click-to-switch; Clear empties the active pane's pre-element.

const buildLogEl = document.getElementById(
  "cvm-output-buildlog",
) as HTMLPreElement | null;
const outputTabbarEl = document.querySelector<HTMLDivElement>(".cvm-output__tabbar");
const outputClearBtn = document.getElementById("cvm-output-clear");

function timestampHHMMSS(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isAtBottom(): boolean {
  if (!buildLogEl) return false;
  return (
    buildLogEl.scrollTop + buildLogEl.clientHeight >=
    buildLogEl.scrollHeight - 8
  );
}
function scrollToBottomIfNeeded(wasAtBottom: boolean): void {
  if (wasAtBottom && buildLogEl) {
    buildLogEl.scrollTop = buildLogEl.scrollHeight;
  }
}

function appendBuildLog(line: string): void {
  if (!buildLogEl) return;
  const wasAtBottom = isAtBottom();
  buildLogEl.append(
    document.createTextNode(`[${timestampHHMMSS()}] ${line}\n`),
  );
  scrollToBottomIfNeeded(wasAtBottom);
}

/** Append a clickable diagnostic line. Clicking dispatches a
 *  `cvm:jump-to-source` event the editor listens for (see editor.ts);
 *  it switches the editor to `file` if needed and moves the cursor
 *  to `line`. */
function appendBuildLogDiagnostic(
  file: string,
  line: number,
  column: number,
  severity: "error" | "warning" | "info",
  message: string,
): void {
  if (!buildLogEl) return;
  const wasAtBottom = isAtBottom();
  const ts = document.createTextNode(`[${timestampHHMMSS()}] `);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `cvm-buildlog__diag cvm-buildlog__diag--${severity}`;
  btn.dataset.cvmJumpFile = file;
  btn.dataset.cvmJumpLine = String(line);
  btn.dataset.cvmJumpColumn = String(column);
  btn.textContent = `${file}:${line}:${column}: ${severity}: ${message}`;
  buildLogEl.append(ts, btn, document.createTextNode("\n"));
  // Issue #334: plain-English hint under recognised GCC/ld/Rez errors.
  const explained = severity === "info" ? null : explainError(message);
  if (explained) {
    const hint = document.createElement("span");
    hint.className = "cvm-buildlog__hint";
    hint.dataset.cvmHintId = explained.id;
    hint.textContent = `    ? ${explained.hint}\n`;
    buildLogEl.append(hint);
  }
  scrollToBottomIfNeeded(wasAtBottom);
}

// Click-to-jump from the build log to the source line. Editor listens
// for `cvm:jump-to-source` on the window. We dispatch on click; if no
// editor is mounted (e.g. emulator-only failure), the event no-ops.
if (buildLogEl) {
  buildLogEl.addEventListener("click", (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>(
      "[data-cvm-jump-file]",
    );
    if (!btn) return;
    const file = btn.dataset.cvmJumpFile!;
    const lineN = Number(btn.dataset.cvmJumpLine ?? "1");
    const columnN = Number(btn.dataset.cvmJumpColumn ?? "1");
    window.dispatchEvent(
      new CustomEvent("cvm:jump-to-source", {
        detail: { file, line: lineN, column: columnN },
      }),
    );
  });
}

// Cross-module API: anyone (editor.ts in particular) can post a
// diagnostic into the build log via this event. Decoupling lets us
// keep the build log as a UI concern in main.ts without piping a
// handle into mountPlayground.
window.addEventListener("cvm:buildlog-diagnostic", ((e: Event) => {
  const d = (e as CustomEvent<{
    file: string;
    line: number;
    column: number;
    severity: "error" | "warning" | "info";
    message: string;
  }>).detail;
  appendBuildLogDiagnostic(d.file, d.line, d.column, d.severity, d.message);
}) as EventListener);

const BUILD_LOG_PREFIXES = ["[cvm]", "[build-c]", "[build-r]", "[asm]", "[cvm-playground]", "[cvm-stats]", "[cvm-fetch]"];
if (buildLogEl) {
  // Mirror our own identity stamp into the log immediately.
  appendBuildLog(
    `[cvm] build bundleVersion=${BUNDLE_VERSION} toolchainVersion=${TOOLCHAIN_VERSION} builtAt=${BUILT_AT}`,
  );
  appendBuildLog(`[cvm] loaded=${new Date().toISOString()} — click a project on the left to begin.`);

  // Sticky stats banner — main pane in the Build Log tab that
  // updates in place with the most recent [cvm-stats] session summary.
  // The banner stays hidden until the first build emits stats; after
  // that it's pinned above the scrolling log so the cache payoff is
  // observable at a glance instead of scrolling away with other lines.
  const statsBarEl = document.getElementById("cvm-buildlog-statsbar");
  function updateStatsBar(line: string): void {
    if (!statsBarEl) return;
    // Strip the "[cvm-stats] " prefix so the banner reads as a
    // standalone summary; keep the rest verbatim.
    const idx = line.indexOf("]");
    statsBarEl.textContent =
      idx > -1 ? line.slice(idx + 1).trim() : line;
    // Showing the bar shrinks the log, which would stop it following.
    const wasAtBottom = isAtBottom();
    statsBarEl.hidden = false;
    scrollToBottomIfNeeded(wasAtBottom);
  }

  // Proxy console.info so future cvm.* lines also land here. Don't proxy
  // every console method — info is enough for our build-pipeline output.
  const origInfo = console.info.bind(console);
  console.info = (...args: unknown[]) => {
    origInfo(...args);
    const first = args[0];
    if (typeof first !== "string") return;
    if (BUILD_LOG_PREFIXES.some((p) => first.startsWith(p))) {
      // Flatten the args for the log line. console.info uses %s-style
      // splicing on real output but mostly we have a single string.
      const text = args
        .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
        .join(" ");
      appendBuildLog(text);
      // [cvm-stats] lines additionally drive the sticky banner.
      if (first.startsWith("[cvm-stats]")) {
        updateStatsBar(text);
      }
    }
  };
}

if (outputTabbarEl) {
  outputTabbarEl.addEventListener("click", (e) => {
    const tab = (e.target as HTMLElement).closest<HTMLButtonElement>(
      ".cvm-output__tab",
    );
    if (!tab) return;
    const pane = tab.dataset.pane;
    if (!pane) return;
    for (const t of outputTabbarEl.querySelectorAll<HTMLButtonElement>(".cvm-output__tab")) {
      const active = t.dataset.pane === pane;
      t.classList.toggle("cvm-output__tab--active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
      // Becoming-active clears the unread marker — user is now
      // looking at it. console-watcher sets the marker when new
      // cvm_log content arrives while this tab is hidden.
      if (active) t.classList.remove("cvm-output__tab--unread");
    }
    for (const p of document.querySelectorAll<HTMLDivElement>(".cvm-output__pane")) {
      const active = p.dataset.pane === pane;
      p.classList.toggle("cvm-output__pane--active", active);
      p.hidden = !active;
    }
  });
}

if (outputClearBtn) {
  outputClearBtn.addEventListener("click", () => {
    const active = document.querySelector<HTMLDivElement>(
      ".cvm-output__pane--active",
    );
    if (!active) return;
    const pre = active.querySelector<HTMLPreElement>("pre");
    if (pre) pre.textContent = "";
  });
}

// Copy the active output pane to the clipboard. We grab the visible
// stats banner (if present) plus the <pre> content — diagnostic buttons
// inside the pre flatten to their textContent, so warnings/errors come
// across as the same "file:line:col: warning: msg" lines you see on screen.
const outputCopyBtn = document.getElementById("cvm-output-copy") as
  | HTMLButtonElement
  | null;
if (outputCopyBtn) {
  outputCopyBtn.addEventListener("click", async () => {
    const active = document.querySelector<HTMLDivElement>(
      ".cvm-output__pane--active",
    );
    if (!active) return;
    const parts: string[] = [];
    const statsBar = active.querySelector<HTMLDivElement>(
      ".cvm-output__statsbar",
    );
    if (statsBar && !statsBar.hidden && statsBar.textContent) {
      parts.push(statsBar.textContent.trim());
    }
    const pre = active.querySelector<HTMLPreElement>("pre");
    if (pre && pre.textContent) parts.push(pre.textContent);
    const text = parts.join("\n").trimEnd();
    const flash = (label: string) => {
      const orig = outputCopyBtn.textContent ?? "Copy";
      outputCopyBtn.textContent = label;
      outputCopyBtn.disabled = true;
      window.setTimeout(() => {
        outputCopyBtn.textContent = orig;
        outputCopyBtn.disabled = false;
      }, 1500);
    };
    if (!text) {
      flash("(empty)");
      return;
    }
    try {
      await navigator.clipboard.writeText(text + "\n");
      flash("Copied!");
    } catch (err) {
      console.warn("[cvm] clipboard copy failed:", err);
      flash("Copy failed");
    }
  });
}

// "💤 Paused" indicator. The loader fires `cvm:paused-change` on body
// whenever the actual pause state flips. We update both the caption text
// AND set a body class for CSS-driven canvas tinting (handled in style.css).
function renderPauseStatus(paused: boolean) {
  if (!pauseStatus) return;
  pauseStatus.textContent = paused ? "\u{1F4A4} Paused" : "";
  pauseStatus.classList.toggle("emulator-caption__status--paused", paused);
}
renderPauseStatus(false);
window.addEventListener("cvm:paused-change", (ev) => {
  const paused = !!(ev as CustomEvent<{ paused: boolean }>).detail?.paused;
  renderPauseStatus(paused);
});

// Hand the emulator slot to the loader. It owns rendering inside this
// element from this point on (progress UI, then canvas). If anything goes
// wrong it switches to its own error/stub state — main.ts does not need
// to handle failures. We retain the handle so the playground's "Build &
// Run" button can call `boot()` to swap the secondary disk.
const emulatorMount = document.getElementById("emulator-canvas-mount");
type EmulatorHandle = ReturnType<typeof startEmulator>;
let emulatorHandle: EmulatorHandle | null = null;
if (emulatorMount) {
  emulatorHandle = startEmulator(emulatorConfig, emulatorMount);
}

// ── Playground (mounted into the Editor WinBox pane) ───────────────────
//
// Vite's import.meta.env.BASE_URL is the configured base path (e.g. `/`
// in dev, `/classic-vibe-mac/` on Pages); the playground prepends it to
// fetch bundled sample files from `/sample-projects/<project>/<filename>`.
// The mount is async because initPersistence() opens IndexedDB.
const playgroundEl = document.getElementById("cvm-playground");

// Cache the last hot-loaded disk spec so the menubar "Reboot Mac"
// item can re-launch the user's most recently built app without
// re-running the toolchain. `null` until the first Build & Run.
let lastBootSpec:
  | { kind: "inMemory"; name: string; bytes: Uint8Array }
  | null = null;

// ── Cross-tab handoff (wasm-retro-cc → cv-mac) ────────────────────────
//
// The wasm-retro-cc Pages demo's "Run in classic-vibe-mac" button packs
// the user's C source into the URL fragment as
//   #cvm-import-source=<base64url-encoded UTF-8>
// We pick it up BEFORE the playground mounts and write it straight into
// IDB as wasm-hello/hello.c (closest analogue — single-file C, no .r
// needed). The editor's normal startup read then pulls our imported
// source as if the user had typed it themselves, no special reload
// path needed. Fragment is cleared after the write so a page refresh
// doesn't re-overwrite the user's subsequent edits.
//
// Fragment (not query) is intentional on the demo side: GitHub Pages
// preserves it verbatim and the source never reaches a server.
const IMPORT_FRAGMENT_PREFIX = "cvm-import-source=";
function decodeBase64Url(s: string): string | null {
  try {
    let b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
function clearImportFragment(): void {
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch {
    /* best effort */
  }
}
async function consumeImportSourceFragment(): Promise<boolean> {
  const frag = location.hash.replace(/^#/, "");
  if (!frag.startsWith(IMPORT_FRAGMENT_PREFIX)) return false;
  const encoded = frag.slice(IMPORT_FRAGMENT_PREFIX.length);
  const source = decodeBase64Url(encoded);
  if (source === null) {
    console.warn("[cvm] cvm-import-source fragment failed to decode; ignoring");
    return false;
  }
  // 1 MB hard cap. Pure hygiene — a single .c file at the cap is
  // already absurd; anything larger is almost certainly a paste error.
  if (source.length > 1_000_000) {
    console.warn(
      `[cvm] cvm-import-source fragment too large (${source.length} bytes); ignoring`,
    );
    return false;
  }
  try {
    if (
      (await wouldOverwriteEdits("wasm-hello", "hello.c", source)) &&
      !confirmLinkOverwrite("hello.c", findProject("wasm-hello")?.label ?? "wasm-hello")
    ) {
      clearImportFragment();
      return false;
    }
    await persistWriteFile("wasm-hello", "hello.c", source);
    // Make it the file the editor opens, whatever was open last time.
    await persistWriteUiState(UI_PROJECT, "wasm-hello");
    await persistWriteUiState(UI_FILE, "hello.c");
  } catch (e) {
    console.warn("[cvm] cvm-import-source IDB write failed:", e);
    return false;
  }
  // Clear the fragment so a reload doesn't re-trigger the handoff and
  // stomp the user's subsequent edits.
  clearImportFragment();
  console.info(
    `[cvm] imported ${source.length}-byte source from wasm-retro-cc into wasm-hello/hello.c`,
  );
  return true;
}

// Run the import BEFORE mountPlayground so the editor's initial read
// from IDB picks up our writes. The async work is small (one IDB put)
// — typically <50 ms on a warm IDB. mountPlayground waits on this
// promise so the editor's first paint shows the imported content.
const importReady: Promise<boolean> = consumeImportSourceFragment();

// Hydrate the user-projects runtime cache (#308 Phase 1) BEFORE
// mountPlayground runs. The dropdown render + initial project lookup
// both happen during mount; if the cache is empty when they fire, the
// user-projects from a previous session would silently disappear from
// the picker until the next page reload.
async function hydrateUserProjects(): Promise<void> {
  try {
    const list = await getUserProjects();
    setUserProjectsCache(list);
  } catch (e) {
    console.warn("[cvm] failed to hydrate user-projects cache:", e);
  }
}
const userProjectsReady = hydrateUserProjects();

let playgroundReady: Promise<PlaygroundHandle | undefined> | undefined;
if (playgroundEl) {
  // Hot-load callback: hands the patched HFS image to the loader, which
  // tears down the worker, spawns a fresh one with the new disk in the
  // secondary slot, and resolves once the second boot is complete.
  playgroundReady = importReady.then(async (imported) => {
    // User-projects cache must be populated before mountPlayground
    // renders the dropdown / looks up the initial project.
    await userProjectsReady;
    const mount = mountPlayground(
      playgroundEl,
      import.meta.env.BASE_URL,
      emulatorHandle
        ? async ({ bytes, volumeName }) => {
            const spec = {
              kind: "inMemory" as const,
              name: volumeName,
              bytes,
            };
            lastBootSpec = spec;
            await emulatorHandle!.boot(spec);
          }
        : undefined,
    );
    if (imported) {
      // Wait a tick for the playground to finish painting, then drop
      // a one-line confirmation into the Playground's status row so
      // the user knows their source from the wasm-retro-cc demo
      // actually made it across (and gets a nudge toward Build & Run).
      await mount;
      const statusEl = document.getElementById("cvm-pg-status");
      if (statusEl) {
        statusEl.textContent =
          "Imported from wasm-retro-cc — your source is in wasm-hello/hello.c. Hit Build & Run to launch it.";
        statusEl.classList.add("cvm-pg-status--info");
      }
    }
    return mount;
  }).catch(error => {
    console.error("[cvm] could not open playground", error);
    return undefined;
  });
}

// ── Files panel: project dropdown + file list (cv-mac #104) ────────────────
//
// The files panel on the left is the primary navigation surface in the
// IDE layout. It shows two things:
//
//   1. **Project dropdown** — a proxy for the playground's hidden
//      `#cvm-pg-project` select. Changing this dropdown sets the same
//      value on the original and dispatches change, re-using the
//      playground's switchTo() logic.
//
//   2. **File list** — the files of the currently-active project, with
//      the open file highlighted. Clicking a file proxies to the
//      playground's hidden tab bar by simulating a click on the
//      matching `<button data-file>` in `#cvm-pg-tabbar`.
//
// Both surfaces stay in sync with the underlying playground state via
// listeners on the source-of-truth elements (dropdown + tab bar), so
// any switch path (panel, picker, hidden dropdown, future shortcut)
// updates everything without explicit fan-out.

const filesList = document.getElementById("cvm-files-list") as HTMLUListElement | null;
const filesOpenBtn = document.getElementById("cvm-files-open") as HTMLButtonElement | null;
const filesProjectSelect = document.getElementById(
  "cvm-files-project",
) as HTMLSelectElement | null;

function getProjectDropdown(): HTMLSelectElement | null {
  return document.querySelector<HTMLSelectElement>("#cvm-pg-project");
}

function getTabBar(): HTMLDivElement | null {
  return document.querySelector<HTMLDivElement>("#cvm-pg-tabbar");
}

function activeProjectId(): string {
  // The first SAMPLE_PROJECTS entry is the picker default; falling back
  // to a stale id (e.g. "reader") returns a project nothing matches.
  return getProjectDropdown()?.value ?? SAMPLE_PROJECTS[0]!.id;
}

async function switchProject(projectId: string): Promise<void> {
  await playgroundReady;
  const sel = getProjectDropdown();
  if (!sel) return;
  if (sel.value === projectId) return;
  sel.value = projectId;
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  recordRecentProject(projectId);
}

// Apple-menu "Recent Projects" list. localStorage-backed, most-recent
// first, max 5 entries. We push on every actual switch (not on the
// startup load — the user hasn't "chosen" the initial project, they
// just landed on it).
const RECENTS_KEY = "cvm.recentProjects";
const MAX_RECENTS = 5;

function readRecents(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function recordRecentProject(projectId: string): void {
  try {
    const prev = readRecents().filter((id) => id !== projectId);
    prev.unshift(projectId);
    localStorage.setItem(
      RECENTS_KEY,
      JSON.stringify(prev.slice(0, MAX_RECENTS)),
    );
  } catch {
    // localStorage full / sandboxed; recents list is purely a UI
    // affordance, so silent skip is fine.
  }
}

function listRecentProjects(): Array<{ label: string; switchTo: () => void }> {
  const current = activeProjectId();
  const recents = readRecents().filter((id) => id !== current);
  return recents
    .map((id) => findProject(id))
    .filter((p): p is (typeof SAMPLE_PROJECTS)[number] => p !== undefined)
    .map((p) => ({
      label: p.label,
      switchTo: () => switchProject(p.id),
    }));
}

function switchFile(filename: string): void {
  const tabBar = getTabBar();
  if (!tabBar) return;
  const tab = tabBar.querySelector<HTMLButtonElement>(
    `[role="tab"][data-file="${CSS.escape(filename)}"]`,
  );
  if (tab && tab.getAttribute("aria-selected") !== "true") tab.click();
}

function renderFileList(): void {
  if (!filesList) return;
  const tabs = getTabBar()?.querySelectorAll<HTMLButtonElement>('[role="tab"][data-file]');
  const items = Array.from(tabs ?? [], (tab) => {
    const file = tab.dataset.file!;
    const item = document.createElement("li");
    item.className = "cvm-files__item";
    item.classList.toggle("cvm-files__item--active", tab.getAttribute("aria-selected") === "true");
    item.setAttribute("role", "option");
    item.tabIndex = 0;
    item.dataset.file = file;
    const icon = document.createElement("span");
    icon.className = "cvm-files__icon";
    icon.textContent = /\.r$/i.test(file) ? "📋" : /\.h$/i.test(file) ? "📑" : "📄";
    const label = document.createElement("span");
    label.className = "cvm-files__label";
    label.textContent = file;
    item.append(icon, label);
    return item;
  });
  filesList.replaceChildren(...items);
}

/** Mirror the playground's project list and selection. The panel's own
 *  markup only has the shipped samples, so without the copy a duplicated
 *  project couldn't be picked here. */
function syncFilesProjectSelect(): void {
  const source = getProjectDropdown();
  if (!filesProjectSelect || !source) return;
  if (filesProjectSelect.options.length !== source.options.length) {
    filesProjectSelect.replaceChildren(
      ...Array.from(source.options, (option) => option.cloneNode(true)),
    );
  }
  filesProjectSelect.value = source.value;
}

if (filesProjectSelect) {
  filesProjectSelect.addEventListener("change", () => {
    switchProject(filesProjectSelect.value);
  });
}

if (filesList) {
  filesList.addEventListener("click", (e) => {
    const li = (e.target as HTMLElement).closest<HTMLLIElement>(".cvm-files__item");
    if (!li) return;
    const f = li.dataset.file;
    if (f) switchFile(f);
  });
  filesList.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const li = (e.target as HTMLElement).closest<HTMLLIElement>(".cvm-files__item");
    if (!li) return;
    e.preventDefault();
    const f = li.dataset.file;
    if (f) switchFile(f);
  });

  // Settle into change listeners on both the project dropdown and the
  // tab bar. The playground mounts async; poll briefly until present.
  const settle = () => {
    syncFilesProjectSelect();
    renderFileList();
    const sel = getProjectDropdown();
    const tabBar = getTabBar();
    if (!sel || !tabBar) {
      window.setTimeout(settle, 80);
      return;
    }
    sel.addEventListener("change", () => {
      syncFilesProjectSelect();
      renderFileList();
    });
    // The tab bar's contents change when the user clicks a tab —
    // editor.ts dispatches no event for this, so we observe the DOM.
    new MutationObserver(() => {
      syncFilesProjectSelect();
      renderFileList();
    }).observe(tabBar, {
      attributes: true,
      attributeFilter: ["aria-selected"],
      subtree: true,
      childList: true,
    });
  };
  settle();
}

// ── Duplicate-as-new-project (#308 Phase 1) ────────────────────────────
//
// File → "Duplicate as new project…" — clones the currently-active
// project (any shelf sample, or another user-project) into a new
// IDB-only user project. The user names it + picks a 4-letter creator
// code; we duplicate every file's current contents (whatever the user
// has edited it to, not the bundled defaults), persist a new
// SampleProject record under `cvm:user-projects`, refresh the dropdown
// in place via the `cvm:user-projects-changed` event, and switch the
// editor to the new project.
//
// Limitations (filed under #308 for the polish PR):
//   - No delete affordance yet — clearing IDB is the workaround for now.
//   - No rename — user picks the label at create time.

function slugifyProjectLabel(label: string): string {
  const s = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return s.length > 0 ? s.slice(0, 24) : "project";
}

/**
 * "Sunny Greeting" → "SunnyGreeting.bin"; undefined if nothing usable is
 * left. The name shares a disk with the project's binary assets
 * (`icons.rsrc.bin` → "Icons"), so it mustn't match one, and a leading
 * "_" would sort after the disk's own icon file.
 */
function outputNameFromLabel(label: string, assets: readonly string[] = []): string | undefined {
  const name = label.replace(/[^A-Za-z0-9_-]+/g, "").replace(/^[_-]+/, "").slice(0, 28);
  if (!name) return undefined;
  const taken = assets.some((a) => a.replace(/\.rsrc\.bin$/i, "").toLowerCase() === name.toLowerCase());
  return `${name}${taken ? "App" : ""}.bin`;
}

async function handleDuplicateProject(): Promise<void> {
  const srcId = activeProjectId();
  const src = findProject(srcId);
  if (!src) {
    console.warn("[cvm] duplicate: no active project");
    return;
  }
  const label = window.prompt(
    "Name your new project:",
    `${src.label} (copy)`,
  );
  if (!label || !label.trim()) return;
  const creator = window.prompt(
    "Creator code: 4 characters that tell the Mac which app this is. Any 4 will do, as long as your other apps don't use them:",
    src.appCreator === "????" ? "CVUS" : src.appCreator,
  );
  if (!creator || !/^[\x20-\x7E]{4}$/.test(creator)) {
    window.alert("Creator code must be exactly 4 printable ASCII chars.");
    return;
  }

  const baseUrl = import.meta.env.BASE_URL;
  const id = `user-${slugifyProjectLabel(label)}-${Date.now().toString(36)}`;

  // Duplicate the source's current files (including any user-added
  // files in the source project) into the new project id.
  if (!(await (await playgroundReady)?.flushSave())) throw new Error("Couldn’t save the active file.");
  const live = await loadProjectFiles(src);
  for (const filename of live.files) {
    // Prefer the user's edited copy in IDB; fall back to the bundled
    // seed if the file hasn't been edited (only applies to shipped
    // samples, not user-projects).
    let content = await persistReadFile(src.id, filename);
    if (content === undefined) {
      try {
        content = await readOrSeedFile(baseUrl, src.id, filename);
      } catch {
        content = "";
      }
    }
    if (src.files.includes(filename)) {
      if (!(await persistWriteFile(id, filename, content))) throw new Error(`Couldn’t copy ${filename}.`);
    } else {
      await writeUserFile(id, filename, content, "create");
    }
  }

  // Persist the new project's metadata. Shape mirrors SAMPLE_PROJECTS:
  // any properties the editor reads (label, files, rezFile, outputName,
  // appType, appCreator, complexity) are carried straight from the
  // source so the duplicate behaves identically until the user edits.
  const newProject: SampleProject = {
    ...src,
    id,
    label: label.trim(),
    // What the app is called on the Mac, so it isn't named after the sample.
    outputName: outputNameFromLabel(label, src.binaryAssets) ?? src.outputName,
    appCreator: creator,
    // Clone the files list so subsequent mutations to the source don't
    // leak into the duplicate.
    files: [...src.files],
    // Root shipped sample this project descends from (follows a chain
    // of duplicates back to the sample). Reset restores the starter
    // files from that sample's bundled defaults; undefined only when a
    // legacy source can't be traced, in which case Reset is disabled.
    sourceProjectId: resolveResetSource(src, SAMPLE_PROJECTS),
  };
  // Persists it, updates the runtime cache and pings the editor to
  // re-render its dropdown without re-mounting.
  await addUserProject(newProject);

  // Switch the dropdown / editor to the new project. recordRecentProject
  // runs as part of switchProject.
  switchProject(id);
  console.info(`[cvm] duplicated ${src.id} → ${id} ("${label}", ${creator})`);
}

async function handleOpenZip(): Promise<void> {
  console.info("[cvm] open-zip: prompting user for file");
  const file = await pickZipFile();
  if (!file) {
    console.info("[cvm] open-zip: cancelled");
    return;
  }

  const editor = await playgroundReady;
  if (!editor) return;
  // Keep the old buffer from accepting edits while the archive is
  // being unpacked and until the imported file is on screen.
  const progress = document.createElement("dialog");
  progress.textContent = "Opening project ZIP…";
  progress.addEventListener("cancel", event => event.preventDefault());
  document.body.append(progress);
  progress.showModal();
  let remounting = false;
  try {
    if (!await editor.flushSave()) return;
    const result = await importZipFile(file);
    console.info(`[cvm] open-zip: ${summariseImport(result, findProject)}`);
    for (const err of result.errors) console.warn(`[cvm] open-zip: ${err}`);
    if (result.ok && result.projectId) {
      if (!await editor.openImportedProject(result.projectId)) {
        // The archive committed, but the editor couldn't reload its list.
        // Remount from storage before the stale buffer can accept edits.
        remounting = true;
        window.location.reload();
        return;
      }
      recordRecentProject(result.projectId);
    }
    const status = document.getElementById("cvm-pg-status");
    if (status) setStatus(status, summariseImport(result, findProject), result.ok ? "ok" : "info");
  } finally {
    if (!remounting) {
      progress.close();
      progress.remove();
    }
  }
}

if (filesOpenBtn) {
  filesOpenBtn.addEventListener("click", () => {
    openProjectPicker({
      currentProjectId: activeProjectId(),
      onPick: (pid) => switchProject(pid),
      onOpenZip: () => {
        void handleOpenZip();
      },
    });
  });
}

// Menubar dropdown menus (cv-mac #104 Phase 6+). One overlay component
// in menubarMenus.ts handles all five menus; we hand it the actions it
// can invoke from menu items.

// Click the right-aligned "cv-mac <hash>" build stamp to open the
// About box. Same handler as Apple → About, just discoverable from
// anywhere on the screen.
document.getElementById("cvm-menubar-version")?.addEventListener("click", () => {
  openAbout();
});

mountMenubar({
  openAbout,
  openPreferences,
  openHelp,
  openWelcome,
  // Help → Toolbox Reference… opens the pinned WinBox with a sensible
  // first entry. The user can browse from there via the See-Also links;
  // most Toolbox programs touch InitGraf early, so it's a friendly
  // landing page.
  openToolboxReference: () => openToolboxReference("InitGraf"),
  openProjectPicker: () => openProjectPicker({
    currentProjectId: activeProjectId(),
    onPick: (pid) => switchProject(pid),
    onOpenZip: () => { void handleOpenZip(); },
  }),
  openZipPicker: () => { void handleOpenZip(); },
  duplicateCurrentAsNewProject: () => {
    void handleDuplicateProject().catch(error => window.alert(`Couldn’t duplicate project: ${error.message}`));
  },
  openOpenQuickly,
  downloadCurrentZip: () => {
    // The Playground toolbar exposes the canonical download trigger;
    // dispatch a click rather than re-implementing the build/zip flow.
    document.getElementById("cvm-pg-download")?.click();
  },
  resetLayout: () => idePanes.reset(),
  rebootEmulator: () => {
    // Re-mount the most recently built secondary disk and re-launch the
    // app. The menubar dynamic-disabled state should keep this from
    // firing without a cached spec, but defend anyway.
    if (!emulatorHandle || !lastBootSpec) {
      console.info(
        "[cvm] Reboot Mac: no app built yet — run Build & Run first.",
      );
      return;
    }
    // A failed boot already explains itself in the Mac window.
    emulatorHandle.boot(lastBootSpec).catch((err) => {
      console.warn("[cvm] Reboot Mac:", err);
    });
  },
  canRebootEmulator: () => emulatorHandle !== null && lastBootSpec !== null,
  listOpenWindows: () => {
    // Read the WinBox stack from globalThis.WinBox.stack(); each entry
    // exposes the title element + focus(). The four docked panes are
    // always present; palettes (Help / About / Prefs / picker /
    // build-explainer) appear only while open.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const WB: any = (globalThis as any).WinBox;
    if (!WB || typeof WB.stack !== "function") return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stack: any[] = WB.stack();
    return stack.map((wb) => ({
      title: wb.title ?? (wb.body?.parentElement?.querySelector(".wb-title")?.textContent ?? "Window"),
      focus: () => {
        try { wb.focus(); } catch { /* defunct */ }
      },
    }));
  },
  listRecentProjects,
});

// First-run onboarding: opens the welcome modal the first time the
// page loads. No-op once the user dismisses it with "Don't show again"
// checked (default), or whenever they re-open it from the Apple menu.
// Deferred so the playground's mount sequence (project dropdown,
// initial sample seeding) is settled before the modal renders.
maybeShowFirstRunWelcome();

// Open Quickly (⌘P) — quick fuzzy file-jump palette. The menubar's
// File → "Open Quickly…" dispatches the action on its own when focus
// is outside the editor; this handler covers the in-editor case where
// the menubar's keydown handler defers to local keybindings.
installOpenQuicklyShortcut();

// Track which docked pane "owns" the keyboard so ⌘-keys route to the
// right side (host menubar vs. emulated Mac). See activePane.ts.
installActivePaneTracker();

// Fullscreen Mac (Chromium-only) + reserved-shortcut notice
// (Firefox/Safari). Wires the caption-row button and the one-shot
// info banner; see fullscreenMac.ts for the support split.
installFullscreenMac();
