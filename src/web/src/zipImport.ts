/**
 * Import a project from a .zip file (cv-mac #104 Phase 5).
 *
 * Designed to round-trip with the playground's existing
 * "Download .zip" export, which writes entries as
 * `<projectId>/<filename>`. We re-use that format on import:
 *
 *   - Walk every entry in the zip.
 *   - Detect the `<projectId>/<filename>` prefix.
 *   - Restore starter files or register valid New file names in projects
 *     this browser already has (samples and duplicates).
 *   - Recreate a duplicated project it doesn't have, from the
 *     `cvm-project.json` description the export includes.
 *
 * After import, the caller (main.ts) switches to the imported project so
 * the new content is visible. We deliberately do not REPLACE files that
 * aren't in the zip — only files present in the zip get overwritten. This
 * matches how IDE project imports usually behave (a partial export is
 * still a useful overlay).
 *
 * If a file in the zip would replace edits the user has saved, we ask
 * first; Cancel leaves the whole project alone.
 *
 * Unknown / extraneous entries (e.g. a README.md added by the user, or
 * entries from a different project) are logged and skipped, never
 * silently merged.
 */

import type JSZip from "jszip";

// JSZip (~96 KB) is only needed when the user actually imports a zip,
// so it's loaded on demand rather than on the initial page load.
async function loadJSZip(): Promise<typeof JSZip> {
  return (await import("jszip")).default;
}
import { SAMPLE_PROJECTS, findProject, type SampleProject } from "./playground/types";
import {
  addUserProject,
  isUserFilename,
  writeFile,
  wouldOverwriteEdits,
  writeUserFile,
} from "./playground/persistence";
import { PROJECT_META_FILENAME, parseProjectMeta } from "./playground/projectMeta";

export interface ImportResult {
  ok: boolean;
  projectId: string | null;
  filesImported: string[];
  filesSkipped: string[];
  errors: string[];
}

/** Open a file picker, read the selected .zip, and import. */
export async function chooseAndImportZip(): Promise<ImportResult> {
  const file = await pickZipFile();
  if (!file) {
    return {
      ok: false,
      projectId: null,
      filesImported: [],
      filesSkipped: [],
      errors: ["No file chosen"],
    };
  }
  return importZipFile(file);
}

export { pickZipFile };

/** Parse a File/Blob as a .zip and write its files into IDB. */
export async function importZipFile(file: Blob): Promise<ImportResult> {
  const result: ImportResult = {
    ok: false,
    projectId: null,
    filesImported: [],
    filesSkipped: [],
    errors: [],
  };

  let zip: JSZip;
  try {
    zip = await (await loadJSZip()).loadAsync(file);
  } catch (e) {
    result.errors.push(`Could not read .zip — ${(e as Error).message ?? e}`);
    return result;
  }

  // Group entries by their <projectId>/ prefix.
  const byProject = new Map<string, Array<{ filename: string; entry: JSZip.JSZipObject }>>();
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (entry.unsafeOriginalName && entry.unsafeOriginalName.split("/").includes("..")) {
      result.filesSkipped.push(entry.unsafeOriginalName);
      continue;
    }
    const slash = path.indexOf("/");
    if (slash <= 0) {
      result.filesSkipped.push(path);
      continue;
    }
    const projectId = path.slice(0, slash);
    const filename = path.slice(slash + 1);
    if (!filename) {
      result.filesSkipped.push(path);
      continue;
    }
    let list = byProject.get(projectId);
    if (!list) {
      list = [];
      byProject.set(projectId, list);
    }
    list.push({ filename, entry });
  }

  if (byProject.size === 0) {
    result.errors.push(
      "The .zip didn't contain any <projectId>/<filename> entries. " +
        "Did you upload a zip exported from this playground's Download button?",
    );
    return result;
  }

  // For each project in the zip, find (or recreate) it and import.
  for (const [projectId, entries] of byProject) {
    const meta = entries.find((e) => e.filename === PROJECT_META_FILENAME);
    const files = entries.filter((e) => e !== meta);
    let project = findProject(projectId);
    const recreate = !project;
    if (!project) {
      try {
        if (!meta) {
          throw new Error(
            "it isn't in this browser, and the .zip doesn't describe it " +
              "(older exports of duplicated projects don't)",
          );
        }
        project = parseProjectMeta(await meta.entry.async("string"), projectId, SAMPLE_PROJECTS);
        const absent = project.files.filter((f) => !files.some((e) => e.filename === f));
        if (absent.length > 0) throw new Error(`the .zip is missing ${absent.join(", ")}`);
      } catch (e) {
        result.errors.push(
          `Skipped project "${projectId}" — ${(e as Error).message ?? e}.`,
        );
        for (const f of files) result.filesSkipped.push(`${projectId}/${f.filename}`);
        continue;
      }
    }
    if (!recreate) {
      const replaced: string[] = [];
      for (const { filename, entry } of files) {
        if (!project.files.includes(filename) && !isUserFilename(filename)) continue;
        let content: string;
        try {
          content = await entry.async("string");
        } catch {
          continue; // damaged entry: nothing to write, and reported below
        }
        if (await wouldOverwriteEdits(project.id, filename, content)) replaced.push(filename);
      }
      if (replaced.length > 0 && !confirmZipOverwrite(replaced, project.label)) {
        result.filesSkipped.push(...files.map((f) => `${projectId}/${f.filename}`));
        continue;
      }
    }
    const importedBefore = result.filesImported.length;
    let writeFailed = false;
    for (const { filename, entry } of files) {
      const starter = project.files.includes(filename);
      if (!starter && !isUserFilename(filename)) {
        result.errors.push(
          `Skipped ${projectId}/${filename} — not a recognised file in project "${project.label}".`,
        );
        result.filesSkipped.push(`${projectId}/${filename}`);
        continue;
      }
      try {
        const content = await entry.async("string");
        if (!starter) {
          await writeUserFile(project.id, filename, content, "overwrite");
        } else if (!(await writeFile(project.id, filename, content))) {
          throw new Error("couldn't save to browser storage");
        }
        result.projectId = project.id;
        result.filesImported.push(`${project.id}/${filename}`);
      } catch (e) {
        writeFailed = true;
        result.errors.push(
          `Failed to write ${project.id}/${filename}: ${(e as Error).message ?? e}`,
        );
        result.filesSkipped.push(`${project.id}/${filename}`);
      }
    }
    if (recreate) {
      // List the project only once its files are in place, so a failed
      // import can't leave a broken entry in the project menu.
      try {
        if (writeFailed) throw new Error("some files couldn't be saved");
        await addUserProject(project);
      } catch (e) {
        result.errors.push(`Couldn't add project "${project.label}": ${(e as Error).message ?? e}`);
        result.filesSkipped.push(...result.filesImported.splice(importedBefore));
        if (result.projectId === project.id) result.projectId = null;
      }
    }
  }

  result.ok = result.filesImported.length > 0;
  return result;
}

function confirmZipOverwrite(filenames: string[], projectLabel: string): boolean {
  return window.confirm(
    `You already have "${projectLabel}", and this .zip has different versions of files you've edited:\n\n` +
      `${filenames.join("\n")}\n\n` +
      `Replace your saved copies with the versions from the .zip?\n\n` +
      `Cancel keeps yours. To keep both: cancel, open "${projectLabel}", choose File → Duplicate as new project…, then open the .zip again.`,
  );
}

/** Trigger an `<input type="file">` and resolve to the chosen File (or null). */
function pickZipFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener(
      "change",
      () => {
        const f = input.files?.[0] ?? null;
        document.body.removeChild(input);
        resolve(f);
      },
      { once: true },
    );
    // If the user cancels, the change event never fires. Best we can do
    // is wait for focus to return + a microtask + check `files.length`.
    window.addEventListener(
      "focus",
      () => {
        // Allow the change event to fire first.
        setTimeout(() => {
          if (input.files?.length === 0) {
            try {
              document.body.removeChild(input);
            } catch {
              /* already removed by change handler */
            }
            resolve(null);
          }
        }, 250);
      },
      { once: true },
    );
    input.click();
  });
}

/** Summarise an ImportResult into a single short status line. */
export function summariseImport(result: ImportResult, projectLookup: (id: string) => SampleProject | undefined): string {
  if (!result.ok) {
    if (result.errors.length === 0) return "Import cancelled.";
    return `Import failed: ${result.errors[0]}`;
  }
  const projectLabel =
    (result.projectId && projectLookup(result.projectId)?.label) ??
    result.projectId ??
    "(unknown project)";
  const n = result.filesImported.length;
  let s = `Imported ${n} file${n === 1 ? "" : "s"} into ${projectLabel}.`;
  if (result.errors.length) s += ` ${result.errors.length} warning(s) — see console.`;
  return s;
}
