/**
 * playgroundShell.ts — the playground's static markup plus the small
 * formatting helpers shared by the modules that drive it.
 */

import {
  ICON_BUILD,
  ICON_BUILDRUN,
  ICON_DOWNLOAD,
  ICON_RESET,
  ICON_SHARE,
  ICON_SHOWASM,
} from "./toolbar-icons";

export function escapeHtml(s: string): string {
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
export function renderShell(persistent: boolean, preservedCount: number): string {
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

export function setStatus(
  el: HTMLElement,
  text: string,
  kind: "info" | "ok" | "err",
): void {
  el.textContent = text;
  el.dataset.kind = kind;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
