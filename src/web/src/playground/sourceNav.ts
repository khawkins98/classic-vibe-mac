/**
 * sourceNav.ts — the two jump menus above the editor: Routines (functions
 * and resources in the open file) and Tour (`@cvm-step` annotations).
 */

import type { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { escapeHtml } from "./playgroundShell";

export interface SourceNavDeps {
  rootEl: HTMLElement;
  /** Read lazily: the editor view is created after the menus are wired. */
  getView(): EditorView;
  getFilename(): string;
}

export interface SourceNav {
  /** Rebuild both menus from the open file. */
  refresh(): void;
}

export function mountSourceNav(deps: SourceNavDeps): SourceNav {
  const stepsLabelEl = deps.rootEl.querySelector<HTMLLabelElement>(
    "#cvm-pg-steps-label",
  );
  const stepsSelectEl = deps.rootEl.querySelector<HTMLSelectElement>(
    "#cvm-pg-steps",
  );
  const routinesBarEl = deps.rootEl.querySelector<HTMLDivElement>(
    "#cvm-pg-routines-bar",
  )!;
  const routinesSelectEl = deps.rootEl.querySelector<HTMLSelectElement>(
    "#cvm-pg-routines",
  )!;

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
    const tree = syntaxTree(deps.getView().state);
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
          name = deps.getView().state.doc.sliceString(n.from, n.to);
          return false;
        }
        return true;
      });
      if (name) {
        const line = deps.getView().state.doc.lineAt(node.from).number;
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
    const text = deps.getView().state.doc.toString();
    // Match `data 'TYPE' (id[, "name"]) {` — TYPE is 4 chars.
    const re = /^(?:data|resource)\s+'(....)'\s*\(\s*(-?\d+)(?:\s*,\s*"([^"]*)")?/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const [, type, id, label] = m;
      const line = deps.getView().state.doc.lineAt(m.index).number;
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
    const text = deps.getView().state.doc.toString();
    // Match `<type> <name>(`-shape prototypes at line start. Skip macros
    // (#define / # at line start) + obvious non-decls. False positives
    // are OK — this is for navigation, not parsing.
    //
    // Scanned by hand, a line at a time: a single regex over the whole
    // file backtracked badly enough for a short share link to freeze the tab.
    text.split("\n").forEach((raw, i) => {
      const paren = raw.indexOf("(");
      if (paren < 0) return;
      const head = raw.slice(0, paren).trim();
      let start = head.length;
      while (start > 0 && /\w/.test(head[start - 1]!)) start--;
      const name = head.slice(start);
      const type = head.slice(0, start);
      if (!/^[A-Za-z_]/.test(name) || !/^[A-Za-z_][\w*\s]*$/.test(type)) return;
      // Filter out C keywords that look like func names. Cheap allowlist.
      if (/^(if|for|while|switch|return|sizeof|typedef)$/.test(name)) return;
      out.push({ label: name, line: i + 1 });
    });
    return out;
  }

  /** Re-populate the routines select for the current file. Hides the
   *  bar entirely for file types we don't handle, or for files with
   *  zero recognised routines. */
  function refreshRoutines(): void {
    const fname = deps.getFilename().toLowerCase();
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
    const ln = deps.getView().state.doc.line(line);
    deps.getView().dispatch({
      selection: { anchor: ln.from, head: ln.from },
      scrollIntoView: true,
    });
    deps.getView().focus();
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
    const text = deps.getView().state.doc.toString();
    // Match `/* @cvm-step 3: <body> */` — body may span lines until
    // the */ terminator. Whitespace between marker and number is
    // tolerated; trailing whitespace in the body is trimmed by the
    // post-process below.
    const re = /\/\*\s*@cvm-step\s+(\d+)\s*:/g;
    const out: Array<{ n: number; label: string; line: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const n = parseInt(m[1]!, 10);
      const end = text.indexOf("*/", re.lastIndex);
      if (end < 0) break; // unterminated comment
      const body = text.slice(re.lastIndex, end).replace(/\s+/g, " ").trim();
      re.lastIndex = end + 2;
      const line = deps.getView().state.doc.lineAt(m.index).number;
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
      const ln = deps.getView().state.doc.line(line);
      deps.getView().dispatch({
        selection: { anchor: ln.from, head: ln.from },
        scrollIntoView: true,
      });
      deps.getView().focus();
      stepsSelectEl.value = "";
    });
  }

  return {
    refresh() {
      refreshRoutines();
      refreshSteps();
    },
  };
}
