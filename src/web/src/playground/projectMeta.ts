/**
 * projectMeta.ts — the `cvm-project.json` file inside exported .zips of
 * duplicated projects, so another browser can recreate the project.
 *
 * A .zip can come from anyone, so parsing trusts nothing: every field is
 * checked, and anything that names bundled assets or curated prompts is
 * taken from the shipped sample instead of the file.
 *
 * DOM-free with type-only imports, so tests/unit can load it under Node.
 */

import type { SampleProject } from "./types";

export const PROJECT_META_FILENAME = "cvm-project.json";

const FORMAT = 1;

export function serializeProjectMeta(p: SampleProject): string {
  const { id, label, files, rezFile, outputName, appType, appCreator, complexity, sourceProjectId } = p;
  return JSON.stringify(
    { format: FORMAT, id, label, files, rezFile, outputName, appType, appCreator, complexity, sourceProjectId },
    null,
    2,
  );
}

/** Parse and validate; throws a short, user-readable reason if unusable. */
export function parseProjectMeta(
  text: string,
  projectId: string,
  samples: readonly SampleProject[],
): SampleProject {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${PROJECT_META_FILENAME} isn't valid JSON`);
  }
  const need = (ok: boolean, what: string): void => {
    if (!ok) throw new Error(`${PROJECT_META_FILENAME} has an invalid ${what}`);
  };
  const matches = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);

  need(typeof raw === "object" && raw !== null, "layout");
  need(raw.format === FORMAT, "format version");
  // Same shape main.ts generates, and it can't collide with a sample id.
  need(raw.id === projectId && matches(projectId, /^user-[a-z0-9-]{1,60}$/), "id");
  const label = typeof raw.label === "string" ? raw.label.trim().slice(0, 100) : "";
  need(label.length > 0, "label");
  const files = raw.files;
  need(
    Array.isArray(files) &&
      files.length > 0 &&
      files.length <= 100 &&
      new Set(files).size === files.length &&
      files.every((f) => matches(f, /^[A-Za-z0-9_.-]+\.(c|h|r)$/i)),
    "file list",
  );
  need(raw.rezFile === null || (files as unknown[]).includes(raw.rezFile), "rezFile");
  need(matches(raw.outputName, /^[A-Za-z0-9_-]{1,31}\.bin$/), "outputName");
  need(matches(raw.appType, /^[\x20-\x7E]{4}$/), "appType");
  need(matches(raw.appCreator, /^[\x20-\x7E]{4}$/), "appCreator");
  need([1, 2, 3, 4, 5, 6].includes(raw.complexity as number), "complexity");
  // Unknown when the sample has since been renamed or retired. The user's
  // files are all in the .zip, so import it as a project with no source.
  const source = samples.find((s) => s.id === raw.sourceProjectId);

  return {
    ...source,
    id: projectId,
    label,
    files: [...(files as string[])],
    rezFile: raw.rezFile as string | null,
    outputName: raw.outputName as string,
    appType: raw.appType as string,
    appCreator: raw.appCreator as string,
    complexity: raw.complexity as SampleProject["complexity"],
    sourceProjectId: source?.id,
  };
}
