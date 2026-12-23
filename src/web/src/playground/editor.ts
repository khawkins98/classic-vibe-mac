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
 *
 * This file mounts the editor and wires the toolbar. The heavier parts live
 * next door:
 *   - projectSession.ts — open file, autosave, switching, reset
 *   - buildActions.ts / projectBuild.ts — Build and Build & Run
 *   - sourceNav.ts — Routines and Tour menus
 *   - asmDriver.ts — Show Assembly compiles
 *   - playgroundShell.ts / editorTheme.ts — markup and styling
 */

import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, indentWithTab, history, historyKeymap } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { highlightSelectionMatches } from "@codemirror/search";
import {
  syntaxHighlighting,
  bracketMatching,
  indentOnInput,
  foldGutter,
  foldKeymap,
  indentUnit,
} from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { cpp } from "@codemirror/lang-cpp";
import { rez } from "./lang-rez";
import { toolboxHoverTooltip } from "./toolbox-tooltip";
import { openAsmPalette } from "./asm-palette";
import {
  openToolboxReference,
  isToolboxIdentifier,
} from "./toolbox-reference-window";
import {
  SAMPLE_PROJECTS,
  complexityStars,
  findProject,
  getAllProjects,
  isUserProject,
  type SampleProject,
} from "./types";
import {
  initPersistence,
  readOrSeedFile,
  readUiState,
  writeUiState,
  onStorageReadError,
  loadProjectFiles,
  isUserFilename,
  writeUserFile,
  wouldOverwriteEdits,
  confirmLinkOverwrite,
} from "./persistence";
import { resolveResetSource } from "./persistenceCore";
import { PROJECT_META_FILENAME, serializeProjectMeta } from "./projectMeta";
import { parseShareUrl, buildShareUrl } from "../shareLink";
import { getOptLevel, onOptLevelChange } from "../settings";
import { lintExtensions, clearEditorDiagnostics } from "./error-markers";
import { escapeHtml, renderShell, setStatus } from "./playgroundShell";
import { playgroundHighlight, playgroundTheme } from "./editorTheme";
import { mountSourceNav } from "./sourceNav";
import { mountAsmDriver } from "./asmDriver";
import { mountBuildActions, type HotLoadCallback } from "./buildActions";
import {
  createProjectSession,
  dropSharedContentFromUrl,
  SAVE_DEBOUNCE_MS,
  UI_FILE,
  UI_PROJECT,
} from "./projectSession";

/** UI-state IDB key. */
const UI_CURSOR = "cursor"; // { project, filename, pos }

/**
 * Build the playground DOM inside `rootEl`. Idempotent on a single mount —
 * call once. Returns a handle for flushing edits and opening an imported project.
 *
 * Layout: a single `<section class="window">` containing
 *   1. toolbar (project dropdown + build/download buttons)
 *   2. file tab bar (one tab per project file, ● dirty indicator)
 *   3. CodeMirror mount (role="tabpanel")
 *   4. status row + explanatory paragraph
 */
export interface PlaygroundHandle {
  flushSave(): Promise<boolean>;
  openImportedProject(id: string): Promise<boolean>;
}

export async function mountPlayground(
  rootEl: HTMLElement,
  baseUrl: string,
  hotLoad?: HotLoadCallback,
): Promise<PlaygroundHandle> {
  const { persistent, preservedCount } = await initPersistence(baseUrl);

  rootEl.innerHTML = renderShell(persistent, preservedCount);

  const projectSelect = rootEl.querySelector<HTMLSelectElement>(
    "#cvm-pg-project",
  )!;
  const tabBarEl = rootEl.querySelector<HTMLDivElement>("#cvm-pg-tabbar")!;
  const shareBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-share",
  );
  const downloadBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-download",
  )!;
  const showAsmBtn = rootEl.querySelector<HTMLButtonElement>(
    "#cvm-pg-show-asm",
  )!;
  showAsmBtn.addEventListener("click", () => {
    openAsmPalette();
  });
  const statusEl = rootEl.querySelector<HTMLSpanElement>("#cvm-pg-status")!;
  // Reset button state (handler wired further down). Declared up here
  // so switchTo() can refresh it without a TDZ hazard.
  const resetBtn = rootEl.querySelector<HTMLButtonElement>("#cvm-pg-reset");
  const RESET_TITLE = resetBtn?.title ?? "";
  let resetting = false;
  function updateResetButton(): void {
    if (!resetBtn) return;
    const proj = findProject(session.current.project);
    const source = proj ? resolveResetSource(proj, SAMPLE_PROJECTS) : undefined;
    resetBtn.disabled = resetting || source === undefined;
    if (source === undefined) {
      resetBtn.title =
        "Reset isn't available for this project: it was duplicated before " +
        "the playground recorded which sample it came from, so there are " +
        "no bundled defaults to restore.";
    } else if (source !== session.current.project) {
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

  // 1. URL share params win (someone landed via a shared link).
  // 2. Saved-from-last-session is the normal returning-user path.
  // 3. SAMPLE_PROJECTS[0] is the fresh-install fallback.
  const shareTarget = await parseShareUrl();
  const savedProject = await readUiState<string>(UI_PROJECT);
  const projectTemplate: SampleProject =
    (shareTarget?.projectId ? findProject(shareTarget.projectId) : undefined) ??
    (savedProject ? findProject(savedProject) : undefined) ??
    SAMPLE_PROJECTS[0]!;

  let initialProject: SampleProject;
  try {
    initialProject = await loadProjectFiles(projectTemplate);
  } catch (error) {
    setStatus(statusEl, "Couldn’t load the project file list. Reload to try again.", "err");
    throw error;
  }
  // Share-URL filename trumps the saved last-open file iff it actually
  // exists in the resolved project — otherwise we'd land the user on
  // a "file not found" empty buffer for typo'd share links.
  const savedFile = (await readUiState<string>(UI_FILE)) ?? initialProject.files[0]!;
  const candidateFile =
    (shareTarget?.projectId === initialProject.id &&
    shareTarget.filename &&
    initialProject.files.includes(shareTarget.filename)
      ? shareTarget.filename
      : undefined) ?? savedFile;
  const filename = initialProject.files.includes(candidateFile)
    ? candidateFile
    : initialProject.files[0]!;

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
  projectSelect.value = initialProject.id;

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

  const langCompartment = new Compartment();
  let view!: EditorView;

  const session = createProjectSession({
    baseUrl,
    project: initialProject,
    filename,
    getView: () => view,
    effectsForFile: (file) =>
      langCompartment.reconfigure(extensionsForFile(file)),
    reportError: (message) => setStatus(statusEl, message, "err"),
    onDirtyChange: renderTabBar,
    onBeforeOpen: updateResetButton,
    onOpened: () => {
      renderTabBar();
      sourceNav.refresh();
      // Refresh the Assembly panel (if open). On a switch we still debounce —
      // the user might be tab-cycling and we don't want to fire mid-cycle.
      scheduleAsmCompile();
    },
    onSwitchFailed: () => {
      projectSelect.value = session.getProject().id;
      renderTabBar();
    },
  });
  const { current, flushSave, switchTo } = session;

  const sourceNav = mountSourceNav({
    rootEl,
    getView: () => view,
    getFilename: () => current.filename,
  });
  const scheduleAsmCompile = mountAsmDriver({
    baseUrl,
    getView: () => view,
    getProject: session.getProject,
    current,
  });

  // Mount CodeMirror.
  let initialContent = await readOrSeedFile(baseUrl, current.project, filename);
  // Share-URL content seed: if the URL carried `?c=`, override the
  // IDB/seed content with the link's payload and persist it to IDB so
  // subsequent visits remember the shared edits — asking first if that
  // would replace edits the user has saved. Only applies when the
  // share target's project + file actually resolved to a real file in
  // this project — otherwise we'd silently discard the user's saved
  // work for an unrelated mismatched link.
  if (
    shareTarget?.content !== undefined &&
    shareTarget.projectId === current.project &&
    shareTarget.filename === filename
  ) {
    if (
      !(await wouldOverwriteEdits(current.project, filename, shareTarget.content)) ||
      confirmLinkOverwrite(filename, initialProject.label)
    ) {
      initialContent = shareTarget.content;
      await session.importSharedFile(initialContent);
    } else {
      // Drop the payload so a reload doesn't ask again; the original
      // link still works if they change their mind.
      dropSharedContentFromUrl();
      setStatus(
        statusEl,
        `Kept your saved copy of ${filename}. Open the link again to use the shared version.`,
        "info",
      );
    }
  }

  // Projects and files the sender added exist only in their browser. Say
  // so, rather than quietly opening something else.
  if (
    shareTarget &&
    (shareTarget.projectId !== current.project ||
      (shareTarget.filename && !initialProject.files.includes(shareTarget.filename)))
  ) {
    setStatus(
      statusEl,
      "This link is for a project or file that isn't in this browser. Ask the sender to click Download and send you the .zip, then choose File → Open .zip…",
      "err",
    );
  }

  let cursorTimer: ReturnType<typeof setTimeout> | null = null;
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
      playgroundTheme,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          if (!session.isLoading()) {
            session.recordEdit();
            scheduleAsmCompile();
          }
          // Clear stale diagnostics on any edit. Squiggles on a now-edited
          // line are misleading — better to vanish until the next Build
          // run replays them on the freshly-compiled output.
          clearEditorDiagnostics(update.view);
          // Keep the Routines popup in sync as the user types. Cheap —
          // C path walks the lezer tree once, regex paths scan the
          // (typically <100 KB) source. Debounce only if it shows up
          // in a profile.
          sourceNav.refresh();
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
      if (!session.getProject().files.includes(file)) return;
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
    scheduleAsmCompile();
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
  renderTabBar();
  sourceNav.refresh();

  // ── Tab bar rendering ─────────────────────────────────────────────────────
  // Builds the tab bar from scratch using DOM methods (no innerHTML injection)
  // to avoid escaping issues with filenames.
  function renderTabBar(): void {
    const proj = session.getProject();
    const activeFile = current.filename;
    tabBarEl.innerHTML = "";
    const activeIdx = proj.files.indexOf(activeFile);
    proj.files.forEach((file, idx) => {
      const isActive = file === activeFile;
      const dirty = session.isDirty(proj.id, file);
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
    // included in the live file list after the switch.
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
    if (!isUserFilename(name)) {
      window.alert(
        "Filename must end in .c, .h, or .r and contain only " +
          "letters/digits/underscores/hyphens/dots.",
      );
      return;
    }
    if (session.getProject().files.includes(name)) {
      window.alert(`A file named ${name} already exists in this project.`);
      return;
    }
    const target = session.getProject();
    try {
      await writeUserFile(target.id, name, "", "create");
      if (session.getProject() === target) await switchTo(target.id, name);
    } catch (error) {
      setStatus(statusEl, `Couldn’t add ${name}: ${(error as Error).message}`, "err");
    }
  }

  // Save on tab close so unflushed edits don't go missing.
  window.addEventListener("beforeunload", session.saveOnUnload);

  downloadBtn.addEventListener("click", async () => {
    await flushSave();
    const proj = session.getProject();
    downloadBtn.disabled = true;
    try {
      await downloadProjectAsZip(baseUrl, proj, current.filename, view.state.doc.toString());
    } finally {
      downloadBtn.disabled = false;
    }
  });

  // Share — copy a URL that opens this file with the user's current
  // edits in any browser. A link carries one file, and only samples
  // exist in every browser, so projects and files the user added need
  // the .zip instead. If the encoded URL would exceed our size cap
  // we silently downgrade to a pointer-only link and surface that in
  // the status bar so the user knows the receiver won't see their
  // edits (they should download the .zip and share that instead).
  if (shareBtn) {
    shareBtn.addEventListener("click", async () => {
      shareBtn.disabled = true;
      try {
        const content = view.state.doc.toString();
        const { project: projectId, filename } = current;
        const sample = SAMPLE_PROJECTS.find((p) => p.id === projectId);
        if (!sample?.files.includes(filename)) {
          setStatus(
            statusEl,
            `Links only work for the built-in samples. To send ${sample ? "a file you added" : "a project of your own"}, click Download and share the .zip.`,
            "info",
          );
          return;
        }
        await flushSave();
        const built = await buildShareUrl(projectId, filename, content);
        try {
          await navigator.clipboard.writeText(built.url);
          setStatus(
            statusEl,
            built.truncated
              ? `Link copied, but ${filename} is too big to fit in it, so it opens the original sample. To send your edits, click Download and share the .zip.`
              : session.getProject().files.length > 1
                ? `Link copied with your ${filename}. Other files you changed aren't included; click Download to send them all.`
                : `Link copied with your ${filename}.`,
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
      resetting = true;
      updateResetButton();
      setStatus(statusEl, "Resetting to bundled defaults…", "info");
      try {
        const { restored: fresh, missing, unsaved } =
          await session.resetToBundled(projectId, sourceId, [...proj.files]);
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
        resetting = false;
        updateResetButton();
      }
    });
  }

  mountBuildActions({
    rootEl,
    statusEl,
    baseUrl,
    view,
    hotLoad,
    current,
    getProject: session.getProject,
    flushSave,
    switchTo,
  });

  return {
    flushSave,
    async openImportedProject(id) {
      const template = findProject(id);
      if (!template) return false;
      projectSelect.value = id;
      // The importer flushed and locked the editor before writing the overlay.
      return switchTo(id, template.files[0]!, false);
    },
  };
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

/**
 * Bundle the user's current per-file copies for one project into a single
 * .zip and trigger a download. Files come from IDB (or, on first read,
 * from the bundled `/sample-projects/` copy via `readOrSeedFile`).
 */
async function downloadProjectAsZip(
  baseUrl: string,
  project: SampleProject,
  activeFile: string,
  activeContent: string,
): Promise<void> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  for (const filename of project.files) {
    const content = filename === activeFile ? activeContent : await readOrSeedFile(baseUrl, project.id, filename);
    zip.file(`${project.id}/${filename}`, content);
  }
  // A duplicated project exists only in this browser, so describe it in
  // the archive. File → Open .zip… uses this to recreate it elsewhere.
  const template = findProject(project.id);
  if (template && isUserProject(project.id)) {
    zip.file(`${project.id}/${PROJECT_META_FILENAME}`, serializeProjectMeta(template));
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
