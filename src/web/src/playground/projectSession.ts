/**
 * projectSession.ts — which project and file are open, and getting the
 * user's edits in and out of storage safely.
 *
 * Owns the dirty tracking, the debounced autosave, file/project switching
 * and the storage half of Reset. These share a lot of ordering rules (a
 * save must not land mid-reset, an older switch must not overwrite a newer
 * one), so they live together here. DOM concerns stay in editor.ts, which
 * hears about changes through the callbacks.
 */

import type { EditorView } from "@codemirror/view";
import type { StateEffect } from "@codemirror/state";
import { fileKey, findProject, type SampleProject } from "./types";
import {
  isPersistent,
  isUnreadable,
  loadProjectFiles,
  readOrSeedFile,
  resetProjectToBundled,
  writeFile,
  writeUiState,
} from "./persistence";

/** UI-state IDB keys. */
export const UI_PROJECT = "openProject";
export const UI_FILE = "openFile";

/** Save debounce window. 1 second per the spec. */
export const SAVE_DEBOUNCE_MS = 1000;

export interface ProjectSessionDeps {
  baseUrl: string;
  /** The project (with its full file list) and file to start on. */
  project: SampleProject;
  filename: string;
  /** Read lazily: the editor view is created after the session. */
  getView(): EditorView;
  /** Editor reconfiguration (language) to apply when `filename` opens. */
  effectsForFile(filename: string): StateEffect<unknown>;
  reportError(message: string): void;
  /** Some file's saved/unsaved state may have changed. */
  onDirtyChange(): void;
  /** `current` now points at a new file; the buffer is about to change. */
  onBeforeOpen(): void;
  /** The new file is on screen. */
  onOpened(): void;
  /** A switch failed and the previous project is still open. */
  onSwitchFailed(): void;
}

export interface ProjectSession {
  /** The (project, filename) on screen. Live — read it, don't copy it. */
  readonly current: { readonly project: string; readonly filename: string };
  /** The open project, including any files the user added. */
  getProject(): SampleProject;
  isDirty(projectId: string, file: string): boolean;
  /** True while the session itself is replacing the buffer. */
  isLoading(): boolean;
  /** The user typed: mark the open file dirty and queue an autosave. */
  recordEdit(): void;
  /** Save the open file now. Resolves true once nothing is unsaved. */
  flushSave(): Promise<boolean>;
  /** Fire a queued autosave immediately, without waiting (tab close). */
  saveOnUnload(): void;
  /** Store content that arrived in a share link as the open file. The
   *  link's payload stays in the URL until that has durably landed. */
  importSharedFile(content: string): Promise<void>;
  switchTo(projectId: string, file: string, saveCurrent?: boolean): Promise<boolean>;
  /** Overwrite `files` in `projectId` with `sourceId`'s bundled copies. */
  resetToBundled(
    projectId: string,
    sourceId: string,
    files: readonly string[],
  ): ReturnType<typeof resetProjectToBundled>;
}

export function createProjectSession(deps: ProjectSessionDeps): ProjectSession {
  const { baseUrl, getView } = deps;
  let project = deps.project;

  // Track the (project, filename) the editor currently shows so save
  // closures don't capture a stale pair after a switch.
  const current = { project: project.id, filename: deps.filename };

  // ── Dirty-state tracking (issue #22) ─────────────────────────────────────
  // Maps "${projectId}/${filename}" → edit-version at last user keystroke.
  // Cleared when a save completes at the same version (meaning no new edits
  // happened during the async IDB write).
  const dirtyVersions = new Map<string, number>();

  // Files ("project/file") a Reset is currently overwriting. Saves to
  // them are dropped while the reset runs: the user just chose to
  // discard those edits, and a debounced save landing mid-reset would
  // write the pre-reset buffer over the restored copy.
  const resetBlockedKeys = new Set<string>();

  // Retain the original link until this file has a durable copy, including
  // when a later autosave retries a failed import write.
  let pendingShareFile: string | undefined;

  // Flag set while we do a programmatic view.dispatch(). The editor's
  // docChanged listener checks this to skip marking dirty / scheduling a save.
  let loadingFile = false;
  // Monotone counter for switchTo() race prevention: if a newer call starts
  // while an older one is awaiting, the older one exits early.
  let switchSeq = 0;
  // Debounced save — fires content into IDB 1s after the user stops typing.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  function isDirty(projectId: string, file: string): boolean {
    return dirtyVersions.has(fileKey(projectId, file));
  }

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
          dropSharedContentFromUrl();
          pendingShareFile = undefined;
        }
      } else if (!isUnreadable(projectId, file)) {
        // Unreadable files already got their "won't be saved this
        // session" message from onStorageReadError; a failed put is new.
        deps.reportError(
          `Couldn't save ${file} to browser storage — your edits are kept ` +
            `in this tab only for now.`,
        );
      }
    } catch {
      // Keep dirty state on failure so a subsequent save can retry.
    }
    deps.onDirtyChange();
  }

  function saveCurrentFile(): Promise<void> {
    return saveFile(current.project, current.filename, getView().state.doc.toString());
  }

  function cancelScheduledSave(): boolean {
    if (!saveTimer) return false;
    clearTimeout(saveTimer);
    saveTimer = null;
    return true;
  }

  function scheduleSave(): void {
    cancelScheduledSave();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveCurrentFile();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Swap the buffer without it counting as a user edit. */
  function replaceBuffer(content: string, effects?: StateEffect<unknown>): void {
    const view = getView();
    loadingFile = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
        effects,
        selection: { anchor: 0, head: 0 },
        scrollIntoView: true,
      });
    } finally {
      loadingFile = false;
    }
  }

  async function flushSave(): Promise<boolean> {
    cancelScheduledSave();
    const key = fileKey(current.project, current.filename);
    if (isDirty(current.project, current.filename) || pendingShareFile === key) {
      await saveCurrentFile();
    }
    return (
      !isDirty(current.project, current.filename) &&
      (!isPersistent() || pendingShareFile !== key)
    );
  }

  // Switch the editor's contents to a new file. Saves the previous file
  // first so transient edits don't get dropped. Uses a sequence token to
  // discard results from an older switch that finished after a newer one.
  async function switchTo(
    projectId: string,
    file: string,
    saveCurrent = true,
  ): Promise<boolean> {
    const seq = ++switchSeq;
    if (saveCurrent) await flushSave();
    if (seq !== switchSeq) return false;
    const template = findProject(projectId);
    if (!template) return false;
    let nextProject: SampleProject;
    try {
      nextProject = await loadProjectFiles(template);
    } catch {
      if (seq === switchSeq) {
        deps.reportError("Couldn’t load the project file list. Try opening the project again.");
        deps.onSwitchFailed();
      }
      return false;
    }
    const nextFile = nextProject.files.includes(file)
      ? file
      : nextProject.files[0]!;
    const content = await readOrSeedFile(baseUrl, projectId, nextFile);
    if (seq !== switchSeq) return false;
    const changed = current.project !== projectId;
    project = nextProject;
    current.project = projectId;
    current.filename = nextFile;
    deps.onBeforeOpen();
    replaceBuffer(content, deps.effectsForFile(nextFile));
    deps.onOpened();
    if (changed) window.dispatchEvent(new Event("cvm:project-changed"));
    await writeUiState(UI_PROJECT, projectId);
    await writeUiState(UI_FILE, nextFile);
    return true;
  }

  async function resetToBundled(
    projectId: string,
    sourceId: string,
    files: readonly string[],
  ): ReturnType<typeof resetProjectToBundled> {
    // Pending debounced save: if it's for a file being reset, drop it
    // (those edits are being discarded on purpose — letting it fire
    // mid-reset would write the old buffer over the restored copy);
    // otherwise (a user-added file, which Reset keeps) flush it now.
    if (saveTimer) {
      if (current.project === projectId && files.includes(current.filename)) {
        cancelScheduledSave();
      } else {
        await flushSave();
      }
    }
    for (const f of files) resetBlockedKeys.add(fileKey(projectId, f));
    // Invalidate any in-flight switchTo(): it may be awaiting a
    // pre-reset read and would dispatch stale content.
    switchSeq++;
    try {
      // Fetches every starter file first, then overwrites IDB — a
      // failed fetch throws before anything is written. Files the
      // bundle no longer has (404) are skipped and left as they are.
      const result = await resetProjectToBundled(baseUrl, projectId, sourceId, files);
      // A switchTo() started while the reset ran may have read a
      // pre-reset copy — invalidate it too.
      switchSeq++;
      // Refresh the editor if the active file was one of those reset
      // (a user-added file stays as it is).
      const activeFresh =
        current.project === projectId
          ? result.restored.get(current.filename)
          : undefined;
      if (activeFresh !== undefined) replaceBuffer(activeFresh);
      // Clear dirty markers for every reset file — they now match the
      // bundled source (unless the write didn't persist).
      for (const f of result.restored.keys()) {
        if (!result.unsaved.includes(f)) dirtyVersions.delete(fileKey(projectId, f));
      }
      deps.onDirtyChange();
      return result;
    } finally {
      for (const f of files) resetBlockedKeys.delete(fileKey(projectId, f));
      // Edits typed while the reset ran had their save dropped; if the
      // active file is still dirty (e.g. the reset failed), re-queue it.
      if (!saveTimer && isDirty(current.project, current.filename)) {
        scheduleSave();
      }
    }
  }

  return {
    current,
    getProject: () => project,
    isDirty,
    isLoading: () => loadingFile,
    recordEdit() {
      const key = fileKey(current.project, current.filename);
      dirtyVersions.set(key, (dirtyVersions.get(key) ?? 0) + 1);
      deps.onDirtyChange();
      scheduleSave();
    },
    flushSave,
    saveOnUnload() {
      if (cancelScheduledSave()) void saveCurrentFile();
    },
    async importSharedFile(content) {
      pendingShareFile = fileKey(current.project, current.filename);
      await saveFile(current.project, current.filename, content);
    },
    switchTo,
    resetToBundled,
  };
}

/** Remove a share link's `?c=` payload so a reload opens the stored copy. */
export function dropSharedContentFromUrl(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("c");
  window.history.replaceState(window.history.state, "", url);
}
