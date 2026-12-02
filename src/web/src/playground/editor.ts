/**
 * editor.ts — CodeMirror 6 mount + project dropdown + file tab bar + zip download.
 *
 *   - One CodeMirror instance, swapped in-place when the active tab changes.
 *   - C syntax highlighting via `@codemirror/lang-cpp`. `.r` (Rez) files
 *     get Rez syntax highlighting via the local `lang-rez` module (issue #23).
 *     Everything else gets plain text.
 *   - Edits debounce-save to IDB on every keystroke (1s) AND save
 *     immediately on file/project switch. Unsaved files show a ● dirty
 *     indicator on their tab (issue #22).
 *   - "Download project as zip" button packages the user's CURRENT edits
 *     for the selected project as a `.zip` (no boot disks, no build
 *     outputs, just `.c` / `.r` / `.h`).
 */

import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, indentWithTab, history, historyKeymap } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { highlightSelectionMatches } from "@codemirror/search";
import {
  HighlightStyle,
  syntaxHighlighting,
  bracketMatching,
  indentOnInput,
  foldGutter,
  foldKeymap,
  indentUnit,
} from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { tags as t } from "@lezer/highlight";
import { cpp } from "@codemirror/lang-cpp";
import { syntaxTree } from "@codemirror/language";
import { rez } from "./lang-rez";
import { toolboxHoverTooltip } from "./toolbox-tooltip";
import {
  openAsmPalette,
  isAsmPaletteOpen,
  onAsmPaletteOpen,
  setAsmStatus,
  setAsmMeter,
  setAsmContent,
  setAsmStderr,
} from "./asm-palette";
import {
  ICON_BUILD,
  ICON_BUILDRUN,
  ICON_DOWNLOAD,
  ICON_RESET,
  ICON_SHARE,
  ICON_SHOWASM,
} from "./toolbar-icons";
import {
  openToolboxReference,
  isToolboxIdentifier,
} from "./toolbox-reference-window";

// Build pipeline (cc1 driver, Rez, HFS patcher, fork splicers) is only
// needed once the user builds, so it lives in its own lazily-loaded
// chunk. The module loader memoises the import; repeat calls are cheap.
// If the tab outlived a redeploy, the old hashed chunk 404s; say so
// plainly instead of surfacing "Failed to fetch dynamically imported module".
const loadBuildPipeline = () =>
  import("./buildPipeline").catch((err) => {
    throw new Error(
      `Couldn't load the build tools — the playground may have been updated since this tab opened. Reload the page and try again. (${err instanceof Error ? err.message : String(err)})`,
    );
  });

import {
  SAMPLE_PROJECTS,
  TOOLCHAIN_VERSION,
  complexityStars,
  findProject,
  getAllProjects,
  type SampleProject,
} from "./types";
import type { Diagnostic } from "./preprocessor";
import {
  initPersistence,
  isPersistent,
  readOrSeedFile,
  writeFile,
  readUiState,
  writeUiState,
  resetProjectToBundled,
  onStorageReadError,
  isUnreadable,
  getUserFilenames,
  addUserFilename,
} from "./persistence";
import { resolveResetSource } from "./persistenceCore";
import { consumeFetchMs } from "./fetchStats";
import { dispatchBuildPhase } from "./buildProgressWindow";
import { showTryThisNext } from "./tryThisNextCard";
import { parseShareUrl, buildShareUrl } from "../shareLink";
import { getOptLevel, onOptLevelChange } from "../settings";
import type { ExtraFile } from "./hfs-patcher";
import {
  showBuildExplainer,
  showBuildExplainerIfFirstTime,
  type BuildExplainContext,
} from "./build-explainer";
import {
  lintExtensions,
  setEditorDiagnostics,
  clearEditorDiagnostics,
} from "./error-markers";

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

/** UI-state IDB keys. */
const UI_PROJECT = "openProject";
const UI_FILE = "openFile";
const UI_CURSOR = "cursor"; // { project, filename, pos }

/** Save debounce window. 1 second per the spec. */
const SAVE_DEBOUNCE_MS = 1000;

/**
 * Build the playground DOM inside `rootEl`. Idempotent on a single mount —
 * call once. Returns a small handle exposing show/hide so the settings
 * checkbox can collapse the section.
 *
 * Layout: a single `<section class="window">` containing
 *   1. toolbar (project dropdown + build/download buttons)
 *   2. file tab bar (one tab per project file, ● dirty indicator)
 *   3. CodeMirror mount (role="tabpanel")
 *   4. status row + explanatory paragraph
 */
/** Callback the playground invokes after a successful Build & Run to swap
 *  the secondary disk and reboot the Mac. main.ts wires this to the
 *  EmulatorHandle's `boot` method. Returning a Promise lets the
 *  playground show a spinner until the new boot is fully ready. */
export type HotLoadCallback = (opts: {
  bytes: Uint8Array;
  /** Volume name as the Mac will see it on the desktop. */
  volumeName: string;
}) => Promise<void>;

export async function mountPlayground(
  rootEl: HTMLElement,
  baseUrl: string,
  hotLoad?: HotLoadCallback,
): Promise<void> {
  const { persistent, preservedCount } = await initPersistence(baseUrl);

  rootEl.innerHTML = renderShell(persistent, preservedCount);

  const projectSelect = rootEl.querySelector<HTMLSelectElement>(
    "#cvm-pg-project",
  )!;
  const tabBarEl = rootEl.querySelector<HTMLDivElement>("#cvm-pg-tabbar")!;
  const stepsLabelEl = rootEl.querySelector<HTMLLabelElement>(
    "#cvm-pg-steps-label",
  );
  const stepsSelectEl = rootEl.querySelector<HTMLSelectElement>(
    "#cvm-pg-steps",
  );
  const routinesBarEl = rootEl.querySelector<HTMLDivElement>(
    "#cvm-pg-routines-bar",
  )!;
  const routinesSelectEl = rootEl.querySelector<HTMLSelectElement>(
    "#cvm-pg-routines",
  )!;
  const shareBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-share",
  );
  const downloadBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-download",
  )!;
  const buildBtn = rootEl.querySelector<HTMLButtonElement>("#cvm-pg-build")!;
  const buildRunBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-buildrun",
  )!;
  const showAsmBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-show-asm",
  )!;
  showAsmBtn.addEventListener("click", () => {
    openAsmPalette();
  });
  const whatBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-whatjusthappened",
  )!;
  const statusEl = rootEl.querySelector<HTMLSpanElement>("#cvm-pg-status")!;
  // Reset button state (handler wired further down). Declared up here
  // so switchTo() can refresh it without a TDZ hazard.
  const resetBtn = rootEl.querySelector<HTMLButtonElement>("#cvm-pg-reset");
  const RESET_TITLE = resetBtn?.title ?? "";
  let resetting = false;
  function updateResetButton(): void {
    if (!resetBtn) return;
    const proj = findProject(current.project);
    const source = proj ? resolveResetSource(proj, SAMPLE_PROJECTS) : undefined;
    resetBtn.disabled = resetting || source === undefined;
    if (source === undefined) {
      resetBtn.title =
        "Reset isn't available for this project: it was duplicated before " +
        "the playground recorded which sample it came from, so there are " +
        "no bundled defaults to restore.";
    } else if (source !== current.project) {
      const src = findProject(source);
      resetBtn.title =
        `Discard your edits and restore this project's starter files from ` +
        `the bundled ${src?.label ?? source} sample`;
    } else {
      resetBtn.title = RESET_TITLE;
    }
  }
  // A stored file we couldn't read (after one retry) is shown from the
  // bundled copy but NOT saved over the stored one — tell the user why
  // their edits look missing and that edits to it won't persist.
  onStorageReadError((_project, file) => {
    setStatus(
      statusEl,
      `Couldn't read your saved copy of ${file} from browser storage — ` +
        `showing the bundled version instead. Your saved copy is untouched; ` +
        `edits to ${file} won't be saved this session. Reload to try again.`,
      "err",
    );
  });
  const editorMount = rootEl.querySelector<HTMLDivElement>(
    "#cvm-pg-editor-mount",
  )!;

  // Last Build & Run context; populated after every successful hot-load.
  let lastBuildCtx: BuildExplainContext | null = null;

  // 1. URL share params win (someone landed via a shared link).
  // 2. Saved-from-last-session is the normal returning-user path.
  // 3. SAMPLE_PROJECTS[0] is the fresh-install fallback.
  const shareTarget = await parseShareUrl();
  const savedProject = await readUiState<string>(UI_PROJECT);
  const projectTemplate: SampleProject =
    (shareTarget?.projectId ? findProject(shareTarget.projectId) : undefined) ??
    (savedProject ? findProject(savedProject) : undefined) ??
    SAMPLE_PROJECTS[0]!;

  // Live project: SAMPLE_PROJECTS entry with user-added filenames
  // appended. `project.files` is mutated in place by newFile() (and
  // by the project-switch handler when re-loading from a different
  // sample). The build pipeline gathers sources from `project.files`
  // + `readOrSeedFile` for content, so a freshly-added file flows
  // through Build & Run without extra plumbing — the file just has
  // to be in `project.files` and have content under
  // `<projectId>/<filename>` in IDB.
  const userFiles = await getUserFilenames(projectTemplate.id);
  const project: SampleProject = {
    ...projectTemplate,
    files: [...projectTemplate.files, ...userFiles],
  };
  // Share-URL filename trumps the saved last-open file iff it actually
  // exists in the resolved project — otherwise we'd land the user on
  // a "file not found" empty buffer for typo'd share links.
  const savedFile = (await readUiState<string>(UI_FILE)) ?? project.files[0]!;
  const candidateFile =
    (shareTarget?.projectId === project.id &&
    shareTarget.filename &&
    project.files.includes(shareTarget.filename)
      ? shareTarget.filename
      : undefined) ?? savedFile;
  const filename = project.files.includes(candidateFile)
    ? candidateFile
    : project.files[0]!;

  // Seed project dropdown. Star-prefix the option text so visitors
  // can read the project's complexity level at a glance (#233 stepped-
  // complexity demo curation). `★★★☆☆ Wasm Snake (game)` etc.
  // Includes user-created projects appended after the shipped samples
  // (see types.ts `getAllProjects`).
  function renderProjectDropdown(): void {
    projectSelect.innerHTML = getAllProjects()
      .map(
        (p) =>
          `<option value="${p.id}">${complexityStars(p.complexity)}  ${escapeHtml(p.label)}</option>`,
      )
      .join("");
  }
  renderProjectDropdown();
  projectSelect.value = project.id;

  // Cross-module hook so main.ts (where the File menu wires
  // "Duplicate as new project…") can refresh the dropdown after a
  // user-project is created/removed without re-mounting the editor.
  window.addEventListener("cvm:user-projects-changed", (() => {
    const prev = projectSelect.value;
    renderProjectDropdown();
    // Try to keep the same selection; if the project was deleted, the
    // dropdown silently falls back to its first option and the caller
    // is expected to dispatch a switch.
    if ([...projectSelect.options].some((o) => o.value === prev)) {
      projectSelect.value = prev;
    }
  }) as EventListener);

  // ── Dirty-state tracking (issue #22) ─────────────────────────────────────
  // Maps "${projectId}/${filename}" → edit-version at last user keystroke.
  // Cleared when a save completes at the same version (meaning no new edits
  // happened during the async IDB write).
  const dirtyVersions = new Map<string, number>();

  function fileKey(projectId: string, file: string): string {
    return `${projectId}/${file}`;
  }
  function isDirty(projectId: string, file: string): boolean {
    return dirtyVersions.has(fileKey(projectId, file));
  }
  function markDirty(projectId: string, file: string): void {
    const key = fileKey(projectId, file);
    dirtyVersions.set(key, (dirtyVersions.get(key) ?? 0) + 1);
    updateTabBar();
  }

  // Files ("project/file") a Reset is currently overwriting. Saves to
  // them are dropped while the reset runs: the user just chose to
  // discard those edits, and a debounced save landing mid-reset would
  // write the pre-reset buffer over the restored copy.
  const resetBlockedKeys = new Set<string>();

  // Retain the original link until this file has a durable copy, including
  // when a later autosave retries a failed import write.
  let pendingShareFile: string | undefined;

  // Central save point — wraps writeFile() with version-aware dirty clearing.
  async function saveFile(
    projectId: string,
    file: string,
    content: string,
  ): Promise<void> {
    const key = fileKey(projectId, file);
    if (resetBlockedKeys.has(key)) return;
    const versionAtSave = dirtyVersions.get(key) ?? 0;
    try {
      const persisted = await writeFile(projectId, file, content);
      if (persisted) {
        // Clear dirty only if no new edits arrived during the async write.
        if ((dirtyVersions.get(key) ?? 0) === versionAtSave) {
          dirtyVersions.delete(key);
        }
        if (key === pendingShareFile && isPersistent()) {
          const url = new URL(window.location.href);
          url.searchParams.delete("c");
          window.history.replaceState(window.history.state, "", url);
          pendingShareFile = undefined;
        }
      } else if (!isUnreadable(projectId, file)) {
        // Unreadable files already got their "won't be saved this
        // session" message from onStorageReadError; a failed put is new.
        setStatus(
          statusEl,
          `Couldn't save ${file} to browser storage — your edits are kept ` +
            `in this tab only for now.`,
          "err",
        );
      }
    } catch {
      // Keep dirty state on failure so a subsequent save can retry.
    }
    updateTabBar();
  }

  // Flag set while switchTo() does a programmatic view.dispatch(). The
  // docChanged listener checks this to skip marking dirty / scheduling a save.
  let loadingFile = false;
  // Monotone counter for switchTo() race prevention: if a newer call starts
  // while an older one is awaiting, the older one exits early.
  let switchSeq = 0;

  // Track the (project, filename) the editor currently shows so save
  // closures don't capture a stale pair after a switch. Declared up here
  // so the updateListener (which fires on the very first render) can
  // safely reference it without hitting a TDZ.
  const current: { project: string; filename: string } = {
    project: project.id,
    filename,
  };

  // Mount CodeMirror.
  let initialContent = await readOrSeedFile(baseUrl, project.id, filename);
  // Share-URL content seed: if the URL carried `?c=`, override the
  // IDB/seed content with the link's payload and persist it to IDB so
  // subsequent visits remember the shared edits. Only applies when the
  // share target's project + file actually resolved to a real file in
  // this project — otherwise we'd silently discard the user's saved
  // work for an unrelated mismatched link.
  if (
    shareTarget?.content !== undefined &&
    shareTarget.projectId === project.id &&
    shareTarget.filename === filename
  ) {
    initialContent = shareTarget.content;
    pendingShareFile = fileKey(project.id, filename);
    await saveFile(project.id, filename, initialContent);
  }
  const langCompartment = new Compartment();

  // Debounced save — fires content into IDB 1s after the user stops typing.
  // Forward-declare the timers and use a getter for `view` since it doesn't
  // exist yet when scheduleSave is defined.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let cursorTimer: ReturnType<typeof setTimeout> | null = null;
  let view!: EditorView;
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveFile(current.project, current.filename, view.state.doc.toString());
    }, SAVE_DEBOUNCE_MS);
  }
  function scheduleCursorSave() {
    if (cursorTimer) clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      void writeUiState(UI_CURSOR, {
        project: current.project,
        filename: current.filename,
        pos: view.state.selection.main.head,
      });
    }, SAVE_DEBOUNCE_MS);
  }

  // Forward-declaration: the live implementation is installed once the
  // Assembly panel mounts (see initAsmPanel below). Until then any call
  // here is a no-op — relevant because the updateListener fires on the
  // very first dispatch.
  let scheduleAsmCompile: (reason: "edit" | "switch" | "open" | "opt-level") => void =
    () => {};

  // Word-at-position helper used by the ⌘-click → toolbox-reference
  // handler. CodeMirror gives us a character position; we widen it to
  // the surrounding C identifier (letters, digits, underscore).
  function identifierAtPos(view: EditorView, pos: number): string | null {
    const line = view.state.doc.lineAt(pos);
    const col = pos - line.from;
    if (col < 0 || col > line.text.length) return null;
    const isIdent = (c: string) => /[A-Za-z0-9_]/.test(c);
    const probe = col === line.text.length ? col - 1 : col;
    if (probe < 0 || !isIdent(line.text[probe] ?? "")) return null;
    let from = probe;
    while (from > 0 && isIdent(line.text[from - 1] ?? "")) from--;
    let to = probe + 1;
    while (to < line.text.length && isIdent(line.text[to] ?? "")) to++;
    return line.text.slice(from, to);
  }

  // HighlightStyle for the playground's main editor (cpp() + rez()).
  // Mirrors the warm earth-tone palette m68kHighlight uses in
  // lang-m68k.ts so the C source and the Show-Assembly pane feel like
  // the same app rather than two unrelated editors. Subdued by
  // design — neon IDE colours would clash with the System 7 chrome.
  //
  // Bug context (#196): editor.ts wired `cpp()` and `rez()` as
  // language packs but never called syntaxHighlighting() on top, so
  // the C view rendered monochrome while the assembly view (which
  // ships its own HighlightStyle) had colour. This adds the missing
  // styling for the main editor.
  const playgroundHighlight = HighlightStyle.define([
    { tag: t.comment,             color: "#7d6f64", fontStyle: "italic" },
    { tag: t.lineComment,         color: "#7d6f64", fontStyle: "italic" },
    { tag: t.blockComment,        color: "#7d6f64", fontStyle: "italic" },
    { tag: t.keyword,             color: "#1c3e8a", fontWeight: "bold" }, // int, return, if, ...
    { tag: t.controlKeyword,      color: "#1c3e8a", fontWeight: "bold" }, // if, while, for, ...
    { tag: t.definitionKeyword,   color: "#1c3e8a", fontWeight: "bold" }, // typedef, struct, ...
    { tag: t.modifier,            color: "#1c3e8a" },                    // static, const, ...
    { tag: t.typeName,            color: "#155a8a" },                    // WindowPtr, Boolean, ...
    { tag: t.string,              color: "#7a3e23" },
    { tag: t.character,           color: "#7a3e23" },                    // 'A', '\n'
    { tag: t.number,              color: "#155a8a" },
    { tag: t.bool,                color: "#155a8a" },
    { tag: t.null,                color: "#155a8a" },
    { tag: t.meta,                color: "#7c4c00" },                    // #include, #define
    { tag: t.processingInstruction, color: "#7c4c00" },
    { tag: t.macroName,           color: "#7c4c00" },                    // FALSE, TRUE
    { tag: t.function(t.variableName), color: "#603895" },                // function calls
    { tag: t.function(t.definition(t.variableName)),
                                  color: "#603895", fontWeight: "bold" }, // function definitions
    { tag: t.operator,            color: "#5c4d3c" },
    { tag: t.punctuation,         color: "#5c4d3c" },
    { tag: t.bracket,             color: "#5c4d3c" },
  ]);

  const editorState = EditorState.create({
    doc: initialContent,
    extensions: [
      lineNumbers(),
      foldGutter(),
      history(),
      // CodeMirror's built-in search panel. The keymap (⌘F open, ⌘G
      // next, ⇧⌘G prev, ⌘⌥F replace, Esc close) lands after
      // defaultKeymap so it can override any conflicting bindings.
      // `top: true` puts the panel above the editor instead of below
      // (more Mac-OS-8 Find-dialog-like — panels at the bottom feel
      // VS-Code-y).
      search({ top: true }),
      // Editor niceties (cv-mac #196 Phase 2). Each one is a one-liner
      // and a real readability win in a C buffer:
      //   - bracketMatching: highlights matching {/}, (/), [/].
      //   - closeBrackets: auto-inserts the closing brace/paren/quote.
      //   - indentOnInput + indentUnit(2): Enter inside { } indents.
      //   - highlightActiveLine: subtle band on the caret line.
      //   - highlightSelectionMatches: select gWorld → every other
      //     occurrence lights up. Great for source reading.
      bracketMatching(),
      closeBrackets(),
      indentOnInput(),
      indentUnit.of("  "),
      highlightActiveLine(),
      highlightSelectionMatches(),
      // Syntax colouring for C/Rez. The lang packs (cpp(), rez())
      // tokenize the buffer but don't style the tokens; we need a
      // HighlightStyle on top. m68k() already ships its own
      // HighlightStyle (see lang-m68k.ts) so this rule only fires
      // for cpp/rez. Palette mirrors the m68k earth tones so the
      // C view and the Show-Assembly view feel like the same app.
      syntaxHighlighting(playgroundHighlight),
      // Inside-Macintosh-style hover card over Toolbox API symbols
      // (cv-mac #196 Phase 3 MVP). Data + lookup in
      // toolbox-tooltip.ts. Misses (i.e. user variables, locals)
      // are silent so the tooltip doesn't flicker on every word.
      toolboxHoverTooltip,
      // ⌘-click (Ctrl-click on non-Mac) on a known Toolbox identifier
      // opens a pinned WinBox reference window. Same data as the
      // hover tooltip but persistent and with clickable See-Also
      // navigation. Hover for quick scanning, ⌘-click when you want
      // to dig in.
      EditorView.domEventHandlers({
        click: (event, view) => {
          if (!(event.metaKey || event.ctrlKey)) return false;
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos == null) return false;
          const word = identifierAtPos(view, pos);
          if (!word) return false;
          if (!isToolboxIdentifier(word)) return false;
          event.preventDefault();
          openToolboxReference(word);
          return true;
        },
      }),
      keymap.of([
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        ...closeBracketsKeymap,
        ...foldKeymap,
      ]),
      langCompartment.of(extensionsForFile(filename)),
      ...lintExtensions(),
      EditorView.theme(
        {
          "&": {
            backgroundColor: "#ffffff",
            color: "#000000",
            fontFamily: '"Monaco", "Andale Mono", "Courier New", monospace',
            fontSize: "12px",
          },
          ".cm-content": {
            // Cursor: a 2px-wide black caret reads clearly on white. The
            // default CM6 caret is 1px and can disappear at a glance —
            // visitors were missing the affordance entirely.
            caretColor: "#000000",
            cursor: "text",  // I-beam over the editable area.
            padding: "8px 0",
          },
          ".cm-cursor, .cm-dropCursor": {
            borderLeftWidth: "2px",
            borderLeftColor: "#000000",
          },
          ".cm-gutters": {
            backgroundColor: "#dddddd",
            color: "#666666",
            border: "none",
            borderRight: "1px solid #000000",
          },
          ".cm-activeLine": {
            backgroundColor: "rgba(0,0,0,0.04)",
          },
          ".cm-activeLineGutter": {
            backgroundColor: "rgba(0,0,0,0.08)",
          },
          ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection":
            {
              backgroundColor: "#0000aa !important",
              color: "#ffffff",
            },
          // When the editor has focus, draw a subtle period-styled inset
          // border so visitors get unambiguous feedback that they're now
          // in editing mode. Default CM6 outline was suppressed; this
          // replaces it with something that fits the System 7 chrome.
          "&.cm-focused": {
            outline: "none",
            boxShadow: "inset 0 0 0 1px #000000, inset 1px 1px 0 1px #aaaaaa",
          },
          ".cm-scroller": {
            fontFamily: '"Monaco", "Andale Mono", "Courier New", monospace',
            lineHeight: "1.4",
          },
        },
        { dark: false },
      ),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          if (!loadingFile) {
            markDirty(current.project, current.filename);
            scheduleSave();
            scheduleAsmCompile("edit");
          }
          // Clear stale diagnostics on any edit. Squiggles on a now-edited
          // line are misleading — better to vanish until the next Build
          // run replays them on the freshly-compiled output.
          clearEditorDiagnostics(update.view);
          // Keep the Routines popup in sync as the user types. Cheap —
          // C path walks the lezer tree once, regex paths scan the
          // (typically <100 KB) source. Debounce only if it shows up
          // in a profile.
          refreshRoutines();
          refreshSteps();
        }
        if (update.selectionSet) {
          scheduleCursorSave();
        }
      }),
    ],
  });

  view = new EditorView({
    state: editorState,
    parent: editorMount,
  });

  // Restore cursor if it matches the open file.
  const savedCursor = await readUiState<{
    project: string;
    filename: string;
    pos: number;
  }>(UI_CURSOR);
  if (
    savedCursor &&
    savedCursor.project === current.project &&
    savedCursor.filename === current.filename &&
    savedCursor.pos <= view.state.doc.length
  ) {
    view.dispatch({
      selection: { anchor: savedCursor.pos, head: savedCursor.pos },
      scrollIntoView: true,
    });
  }

  // ── Show Assembly palette driver (wasm-retro-cc #17 / cv-mac #64) ──────
  //
  // The UI itself (WinBox, status line, meter, the read-only m68k CM view)
  // lives in `asm-palette.ts`. This module owns only the *compile pipeline*
  // — file fetching, sibling resolution, debouncing, sequence guards —
  // because that part is tightly coupled to the editor's project/file
  // state. Results are pushed into the palette via its setter functions
  // (no-op when the palette is closed, which is how the closed-by-default
  // gating works — `scheduleAsmCompile` short-circuits on
  // `isAsmPaletteOpen() === false`, so pages whose user never opens the
  // palette pay zero cc1 cost).
  //
  // Recompile triggers (all → scheduleAsmCompile):
  //   • Palette open (handled below via `onAsmPaletteOpen`) — fires an
  //     immediate, non-debounced compile so the viewer doesn't sit empty.
  //   • Main editor doc change AND current file is .c/.h (the
  //     updateListener above)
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
    if (!isCSource(current.filename)) {
      setAsmStatus(
        `${current.filename} isn't a C source — switch to a .c tab to compile.`,
        "info",
      );
      setAsmStderr("");
      return;
    }
    const seq = ++asmSeq;
    setAsmStatus("Compiling…", "info");
    setAsmMeter("compiling…");

    const source = view.state.doc.toString();
    const fname = current.filename;

    // Gather project sibling files so quoted `#include "x.h"` in the
    // active buffer resolves. We read from IDB (or seed) — only the
    // active file uses the live editor buffer.
    const proj = findProject(current.project);
    const siblings: Array<{ name: string; content: string }> = [];
    if (proj) {
      for (const f of proj.files) {
        if (f === fname) continue;
        if (!isCSource(f)) continue;
        try {
          siblings.push({
            name: f,
            content: await readOrSeedFile(baseUrl, proj.id, f),
          });
        } catch {
          // Skip unreadable siblings — cc1 will surface a clear "No such
          // file" if the omission breaks the compile.
        }
      }
    }
    if (seq !== asmSeq) return; // tab switch / edit raced the await

    let result;
    try {
      const { compileToAsm } = await loadBuildPipeline();
      result = await compileToAsm(baseUrl, source, fname, {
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

  // Install the real scheduleAsmCompile (replaces the no-op forward-decl).
  scheduleAsmCompile = (_reason) => {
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
    if (!isCSource(current.filename)) {
      setAsmStatus(
        `${current.filename} isn't a C source — switch to a .c tab to compile.`,
        "info",
      );
      return;
    }
    void runAsmCompile();
  });

  /** Flush a pending debounced save synchronously. */
  async function flushSave(): Promise<void> {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    await saveFile(current.project, current.filename, view.state.doc.toString());
  }

  // Switch the editor's contents to a new file. Saves the previous file
  // first so transient edits don't get dropped. Uses a sequence token to
  // discard results from an older switch that finished after a newer one.
  async function switchTo(projectId: string, file: string): Promise<void> {
    const seq = ++switchSeq;
    await flushSave();
    if (seq !== switchSeq) return;
    const template = findProject(projectId);
    if (!template) return;
    // Live project for the target: template + any user-added filenames.
    // Object.assign mutates the closure-captured `project` so other code
    // sites that read project.files / project.id stay in sync with the
    // currently-active project (newFile() pushes into project.files,
    // build pipeline reads proj.files for source-gathering, etc.).
    const nextUser = await getUserFilenames(projectId);
    const nextProject: SampleProject = {
      ...template,
      files: [...template.files, ...nextUser],
    };
    Object.assign(project, nextProject);
    const nextFile = nextProject.files.includes(file)
      ? file
      : nextProject.files[0]!;
    const content = await readOrSeedFile(baseUrl, projectId, nextFile);
    if (seq !== switchSeq) return;
    current.project = projectId;
    current.filename = nextFile;
    updateResetButton();
    loadingFile = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
        effects: langCompartment.reconfigure(extensionsForFile(nextFile)),
        selection: { anchor: 0, head: 0 },
        scrollIntoView: true,
      });
    } finally {
      loadingFile = false;
    }
    renderTabBar(nextProject, nextFile);
    refreshRoutines();
    refreshSteps();
    await writeUiState(UI_PROJECT, projectId);
    await writeUiState(UI_FILE, nextFile);
    // Refresh the Assembly panel (if open). On a switch we still debounce —
    // the user might be tab-cycling and we don't want to fire mid-cycle.
    scheduleAsmCompile("switch");
  }

  /** Move the editor cursor to (line, column) within `file`. Switches
   *  the open tab if `file` differs from current. Used by the Build
   *  log's click-to-jump on diagnostic entries. */
  async function jumpToSource(
    file: string,
    line: number,
    column: number,
  ): Promise<void> {
    // Switch tabs first if needed; the dispatch below races otherwise.
    if (file !== current.filename) {
      const proj = findProject(current.project);
      if (!proj || !proj.files.includes(file)) return;
      await switchTo(current.project, file);
    }
    const doc = view.state.doc;
    const safeLine = Math.max(1, Math.min(line, doc.lines));
    const ln = doc.line(safeLine);
    const col = Math.max(0, Math.min(column - 1, ln.to - ln.from));
    const pos = ln.from + col;
    view.dispatch({
      selection: { anchor: pos, head: pos },
      scrollIntoView: true,
    });
    view.focus();
  }

  // Cross-module hook: main.ts's build-log click handler dispatches
  // this event when the user clicks a diagnostic line.
  window.addEventListener("cvm:jump-to-source", ((e: Event) => {
    const d = (e as CustomEvent<{
      file: string;
      line: number;
      column: number;
    }>).detail;
    void jumpToSource(d.file, d.line, d.column);
  }) as EventListener);

  projectSelect.addEventListener("change", () => {
    const newId = projectSelect.value;
    const newProject = findProject(newId);
    if (!newProject) return;
    void switchTo(newId, newProject.files[0]!);
  });

  // Optimization level lives in Preferences (Edit menu) now. Subscribe
  // here so any change — from the prefs palette or cross-tab storage —
  // refreshes the Show Assembly panel with the new codegen.
  onOptLevelChange(() => {
    console.info(`[cvm] optimization level: -${getOptLevel()}`);
    scheduleAsmCompile("opt-level");
  });

  // ── Tab bar event delegation ──────────────────────────────────────────────
  tabBarEl.addEventListener("click", (e) => {
    // "+" button at the end of the tab bar — adds a new file.
    const newBtn = (e.target as Element).closest(
      "[data-action='new-file']",
    ) as HTMLButtonElement | null;
    if (newBtn) {
      void newFile();
      return;
    }
    const btn = (e.target as Element).closest(
      "[role='tab']",
    ) as HTMLButtonElement | null;
    if (!btn || btn.getAttribute("aria-selected") === "true") return;
    void switchTo(current.project, btn.dataset.file!);
  });

  // Arrow-key navigation with automatic activation (ARIA APG tab pattern).
  tabBarEl.addEventListener("keydown", (e) => {
    const tabs = Array.from(
      tabBarEl.querySelectorAll<HTMLButtonElement>("[role='tab']"),
    );
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (idx === -1) return;
    let next = idx;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      next = (idx + 1) % tabs.length;
      e.preventDefault();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      next = (idx - 1 + tabs.length) % tabs.length;
      e.preventDefault();
    } else if (e.key === "Home") {
      next = 0;
      e.preventDefault();
    } else if (e.key === "End") {
      next = tabs.length - 1;
      e.preventDefault();
    } else {
      return;
    }
    tabs[next]!.focus();
    void switchTo(current.project, tabs[next]!.dataset.file!);
  });

  // Initial tab bar + routines render.
  renderTabBar(project, filename);
  refreshRoutines();
  refreshSteps();

  // ── Tab bar rendering ─────────────────────────────────────────────────────
  // Builds the tab bar from scratch using DOM methods (no innerHTML injection)
  // to avoid escaping issues with filenames.
  function renderTabBar(proj: SampleProject, activeFile: string): void {
    tabBarEl.innerHTML = "";
    const activeIdx = proj.files.indexOf(activeFile);
    proj.files.forEach((file, idx) => {
      const isActive = file === activeFile;
      const dirty = isDirty(proj.id, file);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(isActive));
      btn.setAttribute("aria-controls", "cvm-pg-editor-mount");
      btn.id = `cvm-pg-tab-${idx}`;
      btn.className = "cvm-pg-tab" + (isActive ? " cvm-pg-tab--active" : "");
      btn.tabIndex = isActive ? 0 : -1;
      btn.dataset.file = file;
      if (dirty) {
        btn.setAttribute("aria-label", `${file}, unsaved changes`);
        const indicator = document.createElement("span");
        indicator.className = "cvm-pg-tab__dirty";
        indicator.setAttribute("aria-hidden", "true");
        indicator.textContent = "\u25cf\u00a0"; // ● + non-breaking space
        btn.appendChild(indicator);
      } else {
        btn.setAttribute("aria-label", file);
      }
      const label = document.createElement("span");
      label.textContent = file;
      btn.appendChild(label);
      tabBarEl.appendChild(btn);
    });
    // "+" button at the end of the tab bar — adds a new file to the
    // current project. Stored in IDB only (not in the seeded bundle),
    // tracked under getUserFilenames(projectId), gets included in
    // Build & Run automatically because the build pipeline reads from
    // `project.files` which we extend on add.
    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "cvm-pg-tab cvm-pg-tab--new";
    newBtn.title = "Add a new file to this project";
    newBtn.setAttribute("aria-label", "Add a new file to this project");
    newBtn.dataset.action = "new-file";
    newBtn.textContent = "+";
    tabBarEl.appendChild(newBtn);
    // Point the tabpanel at the active tab for screen readers.
    const editorMount = rootEl.querySelector("#cvm-pg-editor-mount");
    if (editorMount && activeIdx >= 0) {
      editorMount.setAttribute("aria-labelledby", `cvm-pg-tab-${activeIdx}`);
    }
  }

  // ── Routines popup (CodeWarrior-style) ───────────────────────────────
  //
  // A `{} Routines:` dropdown above the editor lists every function
  // definition in the current file. Click → cursor jumps to the function.
  // This is the iconic CodeWarrior IDE affordance from the late-90s Mac;
  // pure period-correct authentication for cv-mac's "vibe-code Mac apps"
  // pitch. C files use the lezer-cpp syntax tree to find
  // FunctionDefinition nodes; .r files use a regex over the source to
  // find `data 'TYPE' (id, "label")` resource declarations (Rez's
  // equivalent unit of structure). .h files: function prototype regex.
  // Anything else hides the bar entirely.

  /** Walk the C/C++ syntax tree and collect FunctionDefinition entries
   *  with their name + line. Returns []
   *  if no defs found (the bar then hides). */
  function extractRoutinesC(): Array<{ label: string; line: number }> {
    const out: Array<{ label: string; line: number }> = [];
    const tree = syntaxTree(view.state);
    tree.cursor().iterate((node) => {
      if (node.name !== "FunctionDefinition") return;
      // The function's name lives in the Declarator subtree's Identifier.
      // The grammar can wrap declarators (FunctionDeclarator → Identifier
      // for plain `void foo()`, or PointerDeclarator → FunctionDeclarator
      // → Identifier for `int *foo()`). Walk descendants for the first
      // Identifier under a FunctionDeclarator.
      let name: string | null = null;
      const inner = node.node.cursor();
      inner.iterate((n) => {
        if (name) return false;
        if (n.name === "Identifier" && n.node.parent?.name === "FunctionDeclarator") {
          name = view.state.doc.sliceString(n.from, n.to);
          return false;
        }
        return true;
      });
      if (name) {
        const line = view.state.doc.lineAt(node.from).number;
        out.push({ label: name, line });
      }
    });
    return out;
  }

  /** Light-touch Rez "routine" extractor: every `data 'TYPE' (id…) {`
   *  declaration. The "name" is the literal label inside the parens if
   *  present, otherwise the type+id. Good enough for jumping around
   *  Glypha's 2.7 MB .r or notepad's MBAR + MENU stack. */
  function extractRoutinesRez(): Array<{ label: string; line: number }> {
    const out: Array<{ label: string; line: number }> = [];
    const text = view.state.doc.toString();
    // Match `data 'TYPE' (id[, "name"]) {` — TYPE is 4 chars.
    const re = /^(?:data|resource)\s+'(....)'\s*\(\s*(-?\d+)(?:\s*,\s*"([^"]*)")?/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const [, type, id, label] = m;
      const line = view.state.doc.lineAt(m.index).number;
      out.push({
        label: label ? `'${type}' ${id} ${label}` : `'${type}' ${id}`,
        line,
      });
    }
    return out;
  }

  /** Header-file routines: function prototypes. Lightweight regex —
   *  enough for clickable navigation in something like Glypha's
   *  Externs.h. */
  function extractRoutinesHeader(): Array<{ label: string; line: number }> {
    const out: Array<{ label: string; line: number }> = [];
    const text = view.state.doc.toString();
    // Match `<type> <name>(`-shape prototypes at line start. Skip macros
    // (#define / # at line start) + obvious non-decls. False positives
    // are OK — this is for navigation, not parsing.
    const re = /^\s*(?:(?:static|extern|pascal|inline)\s+)?[A-Za-z_][\w*\s]*?\s+(\*?)([A-Za-z_]\w*)\s*\(/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const [, , name] = m;
      // Filter out C keywords that look like func names. Cheap allowlist.
      if (/^(if|for|while|switch|return|sizeof|typedef)$/.test(name)) continue;
      const line = view.state.doc.lineAt(m.index).number;
      out.push({ label: name, line });
    }
    return out;
  }

  /** Re-populate the routines select for the current file. Hides the
   *  bar entirely for file types we don't handle, or for files with
   *  zero recognised routines. */
  function refreshRoutines(): void {
    const fname = current.filename.toLowerCase();
    let routines: Array<{ label: string; line: number }> = [];
    if (/\.c$/.test(fname)) routines = extractRoutinesC();
    else if (/\.h$/.test(fname)) routines = extractRoutinesHeader();
    else if (/\.r$/.test(fname)) routines = extractRoutinesRez();

    if (routines.length === 0) {
      routinesBarEl.hidden = true;
      return;
    }
    routinesBarEl.hidden = false;
    // Build the option list. First entry is a non-jumping placeholder so
    // the same routine can be selected again (the change event won't
    // fire if .value doesn't change, but we reset to "" after every
    // jump so subsequent clicks fire).
    const opts: string[] = [
      `<option value="">{} ${routines.length} routine${routines.length === 1 ? "" : "s"}…</option>`,
    ];
    for (const r of routines) {
      opts.push(
        `<option value="${r.line}">${escapeHtml(r.label)}  (line ${r.line})</option>`,
      );
    }
    routinesSelectEl.innerHTML = opts.join("");
    routinesSelectEl.value = "";
  }

  routinesSelectEl.addEventListener("change", () => {
    const line = parseInt(routinesSelectEl.value, 10);
    if (!Number.isFinite(line) || line <= 0) return;
    const ln = view.state.doc.line(line);
    view.dispatch({
      selection: { anchor: ln.from, head: ln.from },
      scrollIntoView: true,
    });
    view.focus();
    // Reset so the user can pick the same entry again.
    routinesSelectEl.value = "";
  });

  // ── Annotated-sample Tour (@cvm-step N: …) ────────────────────────
  //
  // Samples can sprinkle `/* @cvm-step <N>: <text> */` block comments
  // throughout the source. Those become numbered entries in the
  // "→ Tour:" dropdown above the editor — click one and you jump to
  // that landmark + the line briefly flashes. This converts a wall of
  // 400 lines of C into a guided read: "1. set up the toolbox, 2. open
  // the window, 3. here's the event loop". Sorting is by N (not by
  // line position) so authors can re-order without renumbering.
  //
  // The annotations are plain C block comments — no Rez / parser
  // intrusion, no separate metadata file, no IDE-only state.
  function extractSteps(): Array<{ n: number; label: string; line: number }> {
    const text = view.state.doc.toString();
    // Match `/* @cvm-step 3: <body> */` — body may span lines until
    // the */ terminator. Whitespace between marker and number is
    // tolerated; trailing whitespace in the body is trimmed by the
    // post-process below.
    const re = /\/\*\s*@cvm-step\s+(\d+)\s*:\s*([\s\S]*?)\*\//g;
    const out: Array<{ n: number; label: string; line: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const n = parseInt(m[1]!, 10);
      const body = m[2]!.replace(/\s+/g, " ").trim();
      const line = view.state.doc.lineAt(m.index).number;
      out.push({ n, label: body, line });
    }
    // Sort by step number, not by line position, so authors can place
    // a "step 1" intro at the bottom of the file if they want to.
    out.sort((a, b) => a.n - b.n);
    return out;
  }

  function refreshSteps(): void {
    if (!stepsSelectEl || !stepsLabelEl) return;
    const steps = extractSteps();
    if (steps.length === 0) {
      stepsSelectEl.hidden = true;
      stepsLabelEl.hidden = true;
      return;
    }
    stepsSelectEl.hidden = false;
    stepsLabelEl.hidden = false;
    const opts: string[] = [
      `<option value="">→ ${steps.length} step${steps.length === 1 ? "" : "s"}…</option>`,
    ];
    for (const s of steps) {
      // Cap label length so a verbose annotation doesn't blow out the
      // dropdown width. CodeMirror's gutter already shows the line.
      const trimmed =
        s.label.length > 70 ? s.label.slice(0, 67) + "…" : s.label;
      opts.push(
        `<option value="${s.line}">${s.n}. ${escapeHtml(trimmed)}</option>`,
      );
    }
    stepsSelectEl.innerHTML = opts.join("");
    stepsSelectEl.value = "";
  }

  if (stepsSelectEl) {
    stepsSelectEl.addEventListener("change", () => {
      const line = parseInt(stepsSelectEl.value, 10);
      if (!Number.isFinite(line) || line <= 0) return;
      const ln = view.state.doc.line(line);
      view.dispatch({
        selection: { anchor: ln.from, head: ln.from },
        scrollIntoView: true,
      });
      view.focus();
      stepsSelectEl.value = "";
    });
  }

  /** Add a new (empty) file to the active project. Prompts the user
   *  for a filename, validates extension + collision, persists the
   *  empty content + filename, and switches the editor to it. */
  async function newFile(): Promise<void> {
    const raw = window.prompt(
      "New filename (e.g. helper.c, foo.h, my.r):",
      "helper.c",
    );
    if (raw === null) return;                          // user cancelled
    const name = raw.trim();
    if (!name) return;
    if (!/^[A-Za-z0-9_.-]+\.(c|h|r)$/i.test(name)) {
      window.alert(
        "Filename must end in .c, .h, or .r and contain only " +
          "letters/digits/underscores/hyphens/dots.",
      );
      return;
    }
    if (project.files.includes(name)) {
      window.alert(`A file named ${name} already exists in this project.`);
      return;
    }
    await addUserFilename(project.id, name);
    await writeFile(project.id, name, "");
    project.files.push(name);
    await switchTo(project.id, name);
  }

  function updateTabBar(): void {
    const proj = findProject(current.project);
    if (!proj) return;
    renderTabBar(proj, current.filename);
  }

  // Save on tab close so unflushed edits don't go missing.
  window.addEventListener("beforeunload", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      void saveFile(
        current.project,
        current.filename,
        view.state.doc.toString(),
      );
    }
  });

  downloadBtn.addEventListener("click", async () => {
    await flushSave();
    const projectId = current.project;
    const proj = findProject(projectId);
    if (!proj) return;
    downloadBtn.disabled = true;
    try {
      await downloadProjectAsZip(baseUrl, proj);
    } finally {
      downloadBtn.disabled = false;
    }
  });

  // Share — copy a URL that opens this project + the user's current
  // edits in any browser. If the encoded URL would exceed our size cap
  // we silently downgrade to a pointer-only link and surface that in
  // the status bar so the user knows the receiver won't see their
  // edits (they should download the .zip and share that instead).
  if (shareBtn) {
    shareBtn.addEventListener("click", async () => {
      shareBtn.disabled = true;
      try {
        const content = view.state.doc.toString();
        const { project: projectId, filename } = current;
        await flushSave();
        const built = await buildShareUrl(projectId, filename, content);
        try {
          await navigator.clipboard.writeText(built.url);
          setStatus(
            statusEl,
            built.truncated
              ? "Link copied — file too big for URL encoding; shared pointer only (receiver gets the sample, not your edits)."
              : "Share link copied to clipboard.",
            built.truncated ? "info" : "ok",
          );
        } catch {
          // Clipboard denied (insecure context, permissions) — fall
          // back to a prompt() so the user can copy manually. Not as
          // smooth but never silently fails.
          window.prompt(
            built.truncated
              ? "This file is too large to include your edits. Copy the project link:"
              : "Copy this URL:",
            built.url,
          );
        }
      } finally {
        shareBtn.disabled = false;
      }
    });
  }

  // Reset to bundled defaults — overwrites the current project's starter
  // files with the bundled copies from `public/sample-projects/`. Useful
  // when the sample sources have been updated server-side and the user
  // wants the new defaults instead of their stale in-browser copies.
  //
  // User projects (File → "Duplicate as new project…") reset from the
  // shipped sample they were duplicated from (`sourceProjectId`, or a
  // unique metadata match for legacy duplicates — resolveResetSource).
  // If that can't be determined the button is disabled with a tooltip.
  if (resetBtn) {
    updateResetButton();
    window.addEventListener("cvm:user-projects-changed", updateResetButton);
    resetBtn.addEventListener("click", async () => {
      const projectId = current.project;
      const proj = findProject(projectId);
      if (!proj) return;
      const sourceId = resolveResetSource(proj, SAMPLE_PROJECTS);
      if (sourceId === undefined) {
        updateResetButton();
        return;
      }
      const fromSample = sourceId !== projectId;
      const sourceLabel = findProject(sourceId)?.label ?? sourceId;
      const ok = window.confirm(
        fromSample
          ? `Discard your edits to ${proj.label} and restore its starter ` +
              `files from the bundled ${sourceLabel} sample?\n\nThis replaces ` +
              `every file the project started with. Files you added with ` +
              `New file are kept, and your other projects' edits are kept.`
          : `Discard your edits to ${proj.label} and reload from the bundled ` +
              `defaults?\n\nThis affects every file in this project. Your other ` +
              `projects' edits are kept.`,
      );
      if (!ok) return;
      // Pending debounced save: if it's for a file being reset, drop it
      // (those edits are being discarded on purpose — letting it fire
      // mid-reset would write the old buffer over the restored copy);
      // otherwise (a user-added file, which Reset keeps) flush it now.
      const resetFiles = [...proj.files];
      if (saveTimer) {
        if (current.project === projectId && resetFiles.includes(current.filename)) {
          clearTimeout(saveTimer);
          saveTimer = null;
        } else {
          await flushSave();
        }
      }
      for (const f of resetFiles) resetBlockedKeys.add(fileKey(projectId, f));
      // Invalidate any in-flight switchTo(): it may be awaiting a
      // pre-reset read and would dispatch stale content.
      switchSeq++;
      resetting = true;
      updateResetButton();
      setStatus(statusEl, "Resetting to bundled defaults…", "info");
      try {
        // Fetches every starter file first, then overwrites IDB — a
        // failed fetch throws before anything is written. Files the
        // bundle no longer has (404) are skipped and left as they are.
        const { restored: fresh, missing, unsaved } = await resetProjectToBundled(
          baseUrl,
          projectId,
          sourceId,
          resetFiles,
        );
        // A switchTo() started while the reset ran may have read a
        // pre-reset copy — invalidate it too.
        switchSeq++;
        // Refresh the editor if the active file was one of those reset
        // (a user-added file stays as it is).
        const activeFresh =
          current.project === projectId
            ? fresh.get(current.filename)
            : undefined;
        if (activeFresh !== undefined) {
          loadingFile = true;
          try {
            view.dispatch({
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: activeFresh,
              },
              selection: { anchor: 0, head: 0 },
              scrollIntoView: true,
            });
          } finally {
            loadingFile = false;
          }
        }
        // Clear dirty markers for every reset file — they now match the
        // bundled source (unless the write didn't persist).
        for (const f of fresh.keys()) {
          if (!unsaved.includes(f)) dirtyVersions.delete(fileKey(projectId, f));
        }
        updateTabBar();
        const n = fresh.size;
        let msg =
          `${proj.label} reset to bundled defaults` +
          (fromSample ? ` from ${sourceLabel}` : "") +
          ` (${n} file${n === 1 ? "" : "s"} reloaded).`;
        if (missing.length > 0) {
          msg +=
            ` Kept your copy of ${missing.join(", ")} — no longer in the ` +
            `bundled sample.`;
        }
        if (unsaved.length > 0) {
          msg +=
            ` Couldn't save ${unsaved.join(", ")} to browser storage ` +
            `(restored in this tab only).`;
        }
        setStatus(
          statusEl,
          msg,
          unsaved.length > 0 ? "err" : missing.length > 0 ? "info" : "ok",
        );
      } catch (err) {
        setStatus(
          statusEl,
          `Reset failed: ${(err as Error).message}. Your files were not changed.`,
          "err",
        );
      } finally {
        for (const f of resetFiles) resetBlockedKeys.delete(fileKey(projectId, f));
        // Edits typed while the reset ran had their save dropped; if the
        // active file is still dirty (e.g. the reset failed), re-queue it.
        if (!saveTimer && isDirty(current.project, current.filename)) {
          scheduleSave();
        }
        resetting = false;
        updateResetButton();
      }
    });
  }

  // Single shared in-flight guard for Build and Build & Run. It must be
  // claimed synchronously at the top of each handler, before the first
  // `await flushSave()`: otherwise a fast double-click (or Build followed
  // by Build & Run) starts two builds concurrently, because the buttons
  // were only disabled after that await. Overlapping builds race on the
  // shared wasm toolchain / emulator reboot, and the first build's
  // `finally` re-enabled the buttons while the second was still running.
  let buildInFlight = false;

  buildBtn.addEventListener("click", async () => {
    if (buildInFlight) return;
    buildInFlight = true;
    buildBtn.disabled = true;
    buildRunBtn.disabled = true;
    try {
      await runBuildOnly();
    } catch (e) {
      // flushSave() (IDB write) can reject before runBuildOnly's own try.
      setStatus(statusEl, `Build error: ${(e as Error).message}`, "err");
    } finally {
      buildInFlight = false;
      buildBtn.disabled = false;
      buildRunBtn.disabled = false;
    }
  });

  async function runBuildOnly(): Promise<void> {
    await flushSave();
    const projectId = current.project;
    const proj = findProject(projectId);
    if (!proj) return;

    setStatus(statusEl, "Compiling…", "info");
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
        setStatus(
          statusEl,
          `Built ${stampedName} (${formatBytes(result.bytes!.length)}) in ${result.totalMs.toFixed(0)}ms — downloading.`,
          "ok",
        );
        (await loadBuildPipeline()).triggerDownload(result.bytes!, stampedName);
        dispatchBuildPhase({ phase: "done" });
      } else {
        const first = result.diagnostics[0];
        const msg = first
          ? `${first.severity}: ${first.message} (${first.file}:${first.line})`
          : "Build failed (no diagnostics)";
        setStatus(statusEl, msg, "err");
        dispatchBuildPhase({ phase: "error", message: msg });
      }
    } catch (e) {
      const msg = (e as Error).message;
      setStatus(statusEl, `Build error: ${msg}`, "err");
      dispatchBuildPhase({ phase: "error", message: msg });
    }
  }

  // Build & Run: same Phase 2 build pipeline, but instead of a download,
  // we patch the empty HFS template with the freshly-compiled MacBinary
  // and hand it to the emulator's boot() path.
  buildRunBtn.addEventListener("click", async () => {
    if (!hotLoad) {
      setStatus(
        statusEl,
        "Build & Run isn't wired in this build (no emulator).",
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
      await flushSave();
    } catch (e) {
      releaseBuildLock();
      setStatus(statusEl, `Build & Run error: ${(e as Error).message}`, "err");
      return;
    }
    const proj = findProject(current.project);
    if (!proj) {
      releaseBuildLock();
      return;
    }
    const tStart = performance.now();
    setStatus(statusEl, "Compiling…", "info");
    dispatchBuildPhase({
      phase: "preparing",
      title: `Building ${proj.label}…`,
    });

    try {
      dispatchBuildPhase({ phase: "compiling" });
      const result = await runBuild(baseUrl, proj, view, current.filename);
      if (!result.ok) {
        const first = result.diagnostics[0];
        const msg = first
          ? `${first.severity}: ${first.message} (${first.file}:${first.line})`
          : "Build failed (no diagnostics)";
        setStatus(statusEl, msg, "err");
        dispatchBuildPhase({ phase: "error", message: msg });
        return;
      }
      const buildMs = performance.now() - tStart;
      dispatchBuildPhase({ phase: "packaging" });
      setStatus(
        statusEl,
        `Built in ${buildMs.toFixed(0)}ms — patching disk…`,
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
      const volName = proj.label.slice(0, 27);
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
      for (const assetPath of proj.binaryAssets ?? []) {
        const r = await fetch(
          `${baseUrl}sample-projects/${proj.id}/${assetPath}`,
        );
        if (!r.ok) {
          throw new Error(
            `${proj.id}/${assetPath} fetch failed: HTTP ${r.status}`,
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
      setStatus(statusEl, "Mounting disk…", "info");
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
                await switchTo(current.project, targetFile);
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
      setStatus(
        statusEl,
        `Done in ${totalMs.toFixed(0)}ms (${formatBytes(result.bytes!.length)}) — double-click "${volName}" on the desktop.`,
        "ok",
      );

      // Populate the build context for the explainer modal.
      lastBuildCtx = {
        appName: fname,
        rezFile: current.filename,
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
      setStatus(statusEl, `Build & Run error: ${msg}`, "err");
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

/**
 * Pick CodeMirror language extensions for a filename. C/H/CPP get the
 * cpp grammar; `.r` Rez resource files get the Rez grammar (issue #23);
 * everything else gets plain text (no highlighting).
 */
function extensionsForFile(filename: string) {
  if (/\.(c|h|cpp|hpp|cc|hh)$/i.test(filename)) {
    return [cpp()];
  }
  if (/\.r$/i.test(filename)) {
    return [rez()];
  }
  return [];
}


function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return c;
    }
  });
}

/**
 * Build the static shell. We intentionally use textContent / template
 * placeholders for everything visible; nothing here injects user-controlled
 * HTML. Strict CSP (`script-src 'self'`) is therefore safe — there is no
 * inline script and no `innerHTML` of dynamic content.
 */
function renderShell(persistent: boolean, preservedCount: number): string {
  const banner = persistent
    ? ""
    : `<p class="cvm-pg-banner" role="status">
         Storage isn't available in this browser session — edits won't survive reload.
       </p>`;
  const migrationBanner = preservedCount > 0
    ? `<p class="cvm-pg-banner cvm-pg-banner--info" role="status">
         <strong>Heads-up:</strong> the sample projects were updated.
         Your edits in ${preservedCount} file${preservedCount === 1 ? "" : "s"} were preserved —
         only unmodified files were refreshed to the latest version.
       </p>`
    : "";
  return `
    <div class="window__body">
      ${banner}
      ${migrationBanner}
      <!--
        The project <select> is the canonical project-switching control;
        it lives here because all of editor.ts's internal logic (switchTo,
        readUiState/writeUiState) queries it by id. It is *visually hidden*
        in the IDE layout — main.ts mounts a peer dropdown in the files
        panel that proxies changes here. Tests still find it by id.
      -->
      <label class="cvm-pg-field cvm-pg-field--hidden-in-ide">
        <span class="cvm-pg-field__label">Project</span>
        <select id="cvm-pg-project" class="cvm-pg-select"></select>
      </label>
      <!--
        Iconified build toolbar. Each button carries a hand-drawn 16x16
        pixel-art SVG glyph (toolbar-icons.ts) plus a text label so
        users have visual + textual affordances. SVGs use
        shape-rendering=crispEdges so the icons read as period 1-bit
        pixel art rather than smooth modern vector. Button IDs are
        unchanged so existing JS hooks + Playwright tests still find them.
      -->
      <div class="cvm-pg-toolbar cvm-pg-toolbar--icons" role="group" aria-label="Build controls">
        <button type="button" id="cvm-pg-build"
                class="cvm-pg-iconbtn cvm-pg-iconbtn--primary"
                title="Compile the current project to a .bin and download it">
          <span class="cvm-pg-iconbtn__icon" aria-hidden="true">${ICON_BUILD}</span>
          <span class="cvm-pg-iconbtn__label">Build</span>
        </button>
        <button type="button" id="cvm-pg-buildrun"
                class="cvm-pg-iconbtn cvm-pg-iconbtn--primary"
                title="Compile + hot-load into the running Mac in ~1s">
          <span class="cvm-pg-iconbtn__icon" aria-hidden="true">${ICON_BUILDRUN}</span>
          <span class="cvm-pg-iconbtn__label">Build &amp; Run</span>
        </button>
        <button type="button" id="cvm-pg-download"
                class="cvm-pg-iconbtn"
                title="Download the current project's source files as a .zip">
          <span class="cvm-pg-iconbtn__icon" aria-hidden="true">${ICON_DOWNLOAD}</span>
          <span class="cvm-pg-iconbtn__label">Download</span>
        </button>
        <button type="button" id="cvm-pg-share"
                class="cvm-pg-iconbtn"
                title="Copy a shareable URL that opens this project + your current edits in any browser">
          <span class="cvm-pg-iconbtn__icon" aria-hidden="true">${ICON_SHARE}</span>
          <span class="cvm-pg-iconbtn__label">Share</span>
        </button>
        <button type="button" id="cvm-pg-reset"
                class="cvm-pg-iconbtn"
                title="Discard your edits and reload this project from the latest bundled defaults shipped with the page">
          <span class="cvm-pg-iconbtn__icon" aria-hidden="true">${ICON_RESET}</span>
          <span class="cvm-pg-iconbtn__label">Reset</span>
        </button>
        <button type="button" id="cvm-pg-show-asm"
                class="cvm-pg-iconbtn"
                title="Open the m68k assembly view as a draggable palette — compile this .c to assembly in your browser">
          <span class="cvm-pg-iconbtn__icon" aria-hidden="true">${ICON_SHOWASM}</span>
          <span class="cvm-pg-iconbtn__label">Show ASM</span>
        </button>
      </div>
      <div class="cvm-pg-status-row">
        <p class="cvm-pg-status" id="cvm-pg-status" role="status" aria-live="polite"></p>
        <button type="button" id="cvm-pg-whatjusthappened" class="cvm-pg-btn-what" hidden>
          What just happened?
        </button>
      </div>
      <div id="cvm-pg-tabbar" class="cvm-pg-tabbar" role="tablist" aria-label="Source files"></div>
      <div class="cvm-pg-routines-bar" id="cvm-pg-routines-bar" hidden>
        <label class="cvm-pg-routines-label" for="cvm-pg-routines">{} Routines:</label>
        <select id="cvm-pg-routines" class="cvm-pg-routines-select" title="Jump to a function in the current file (CodeWarrior-style)">
          <option value="">(no routines)</option>
        </select>
        <!-- Take-the-tour selector. Hidden when the active file has no
             @cvm-step annotations. Sibling to Routines so the editor
             chrome stays a single tidy row across both jumpers. -->
        <label class="cvm-pg-routines-label cvm-pg-steps-label"
               for="cvm-pg-steps" hidden id="cvm-pg-steps-label">→ Tour:</label>
        <select id="cvm-pg-steps"
                class="cvm-pg-routines-select cvm-pg-steps-select"
                hidden
                title="Take a guided tour of this sample — jumps to annotated landmarks (@cvm-step) in order">
          <option value="">(no steps)</option>
        </select>
      </div>
      <div id="cvm-pg-editor-mount" class="cvm-pg-editor" role="tabpanel"></div>
      <p class="cvm-pg-mobile-note">
        The editor is hidden on small screens. Open this page on a desktop
        browser to read or edit the source.
      </p>
    </div>
  `;
}

/**
 * Bundle the user's current per-file copies for one project into a single
 * .zip and trigger a download. Files come from IDB (or, on first read,
 * from the bundled `/sample-projects/` copy via `readOrSeedFile`).
 */
async function downloadProjectAsZip(
  baseUrl: string,
  project: SampleProject,
): Promise<void> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  for (const filename of project.files) {
    const content = await readOrSeedFile(baseUrl, project.id, filename);
    zip.file(`${project.id}/${filename}`, content);
  }
  const blob = await zip.generateAsync({ type: "blob" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${project.id}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Revoke after a short delay so the download actually starts. Browsers
  // cancel the download if the URL is revoked too eagerly.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function setStatus(
  el: HTMLElement,
  text: string,
  kind: "info" | "ok" | "err",
): void {
  el.textContent = text;
  el.dataset.kind = kind;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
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

interface BuildOutcome {
  ok: boolean;
  bytes?: Uint8Array;
  totalMs: number;
  diagnostics: { file: string; line: number; column: number; message: string; severity: "error" | "warning" }[];
}

/**
 * The Build pipeline, end-to-end. Owned here in editor.ts because it
 * touches the live view (for diagnostics) and the active project.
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
async function runBuild(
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
  if (proj.rezFile === null) {
    return runBuildInBrowserC(baseUrl, proj, view, activeFile);
  }
  return runBuildMixedCAndR(baseUrl, proj, view, activeFile);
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
  const { createVfs, preprocess, compile, spliceResourceFork } =
    await loadBuildPipeline();
  const vfs = createVfs(baseUrl, proj.id);
  await vfs.prefetch(proj.id, proj.files);
  const pp = preprocess(topSource, proj.rezFile, vfs, {
    Rez: "1", DeRez: "0", true: "1", false: "0", TRUE: "1", FALSE: "0",
  });
  setEditorDiagnostics(view, pp.diagnostics, activeFile);
  for (const d of pp.diagnostics) postBuildLogDiagnostic(d);
  if (pp.diagnostics.some((d) => d.severity === "error")) {
    return {
      ok: false,
      totalMs: performance.now() - t0,
      diagnostics: pp.diagnostics,
    };
  }
  const rez = await compile(baseUrl, pp.output, proj.rezFile);
  const allDiags = [...pp.diagnostics, ...rez.diagnostics];
  setEditorDiagnostics(view, allDiags, activeFile);
  // Only post rez's own diagnostics (we already posted pp's above).
  for (const d of rez.diagnostics) postBuildLogDiagnostic(d);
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
  const prebuilt: Uint8Array[] = [];
  for (const path of assets) {
    const url = `${baseUrl}sample-projects/${proj.id}/${path}`;
    const r = await fetch(url);
    if (!r.ok) {
      throw new Error(
        `precompiledForkAsset ${proj.id}/${path} fetch failed: HTTP ${r.status}`,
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
  const sources: Array<{ filename: string; content: string }> = [];
  for (const f of proj.files) {
    if (!/\.(c|h)$/i.test(f)) continue;
    try {
      sources.push({
        filename: f,
        content:
          activeFile === f
            ? view.state.doc.toString()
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

// Re-export for use elsewhere (e.g. tests).
export { isPersistent };
export { runBuild };
