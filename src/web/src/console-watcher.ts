/**
 * console-watcher.ts — show the Mac-side cvm_log() output in the Output
 * panel's "Console" tab.
 *
 * The worker pushes `console_data` whenever /Shared/__cvm_console.log
 * grows, carrying only the new bytes (it can't be polled: the running
 * emulator never gets round to reading its messages — see
 * pushConsoleOutput in emulator-worker.ts). Here we decode MacRoman, split
 * into lines and append them with a timestamp. `reset` means the app
 * called cvm_log_reset(), so the pane is cleared first.
 *
 * The Console pane DOM lives in idePanes.ts (`#cvm-output-console`).
 * If the element isn't present (older HTML, headless test) the
 * watcher is a silent no-op.
 */

import type { EmulatorWorkerMessage } from "./emulator-worker-types";

// MacRoman → Unicode for high-byte chars users are most likely to hit
// in log lines (typographic dashes, smart quotes, ellipsis, ™/®/©).
// Coverage isn't exhaustive; missing bytes fall back to U+FFFD via the
// Latin-1 baseline decode. ASCII (0x20-0x7E) is identical between
// MacRoman and Latin-1, which is the dominant log-line case.
const MAC_ROMAN_HIGH: Record<number, string> = {
  0xa9: "™", 0xaa: "®", 0xa8: "©", 0xc6: "∆", 0xc7: "«", 0xc8: "»",
  0xc9: "…", 0xd0: "–", 0xd1: "—", 0xd2: "“", 0xd3: "”",
  0xd4: "‘", 0xd5: "’", 0xa5: "•", 0xb6: "∂", 0xb9: "π",
  0xc2: "¬", 0xc3: "√", 0xa0: "†",
};
function macRomanToString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b < 0x80) out += String.fromCharCode(b);
    else if (MAC_ROMAN_HIGH[b]) out += MAC_ROMAN_HIGH[b];
    else out += String.fromCharCode(b); // Latin-1 fallback (lossy for some glyphs)
  }
  return out;
}

let partialLine = ""; // text that didn't end on \n — carry into the next message

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}]`;
}

function getPre(): HTMLPreElement | null {
  return document.getElementById("cvm-output-console") as HTMLPreElement | null;
}

/** Keyword spans to colour-highlight inside log lines. Order matters
 *  — first match wins per character span. Case-insensitive matched. */
const HIGHLIGHT_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  className: string;
}> = [
  { pattern: /\b(error|fail(ed|ure)?|fatal|panic|aborted?)\b/gi,
    className: "cvm-output__log-error" },
  { pattern: /\b(warn(ing)?|caution)\b/gi,
    className: "cvm-output__log-warn" },
];

/** Hide the Console pane's empty-state hint once any non-startup
 *  line has been appended. Idempotent — sets a flag so we don't
 *  re-query the DOM on every line. */
let hintHidden = false;
function hideHintIfPresent(): void {
  if (hintHidden) return;
  const hint = document.getElementById("cvm-output-console-hint");
  if (hint) hint.hidden = true;
  hintHidden = true;
}

/** Apply the active filter (if any) to a single `<div>` line.
 *  Returns true if the line should be visible. */
function applyFilterToElement(el: HTMLElement, query: string): boolean {
  if (!query) return true;
  const visible = el.textContent?.toLowerCase().includes(query) ?? false;
  el.hidden = !visible;
  return visible;
}

/** The live filter query — captured at filter-input time, applied
 *  to new lines as they arrive so newly-emitted output respects the
 *  current filter without the user having to re-type. */
let filterQuery = "";

function appendLine(line: string): void {
  const pre = getPre();
  if (!pre) return;
  const atBottom =
    pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
  // Wrap each line in its own <div> so the filter can hide individual
  // lines without breaking the layout — a <pre> with plain text nodes
  // wouldn't give us that granularity.
  const lineEl = document.createElement("div");
  lineEl.className = "cvm-output__log-line";
  // Timestamp prefix, no highlighting.
  lineEl.append(document.createTextNode(`${timestamp()} `));
  // Body — highlight keywords by splitting + wrapping matches in
  // styled spans. Anything not matched is a plain text node, so
  // XSS isn't a concern.
  appendHighlighted(lineEl, line);
  // Apply the active filter so new lines that don't match are hidden
  // on arrival.
  applyFilterToElement(lineEl, filterQuery);
  pre.append(lineEl);
  if (atBottom) pre.scrollTop = pre.scrollHeight;
  hideHintIfPresent();
  markConsoleTabUnread();
}

/** Append `text` to `parent`, wrapping any matches of the keyword
 *  patterns in styled spans. Everything not matched goes in as a
 *  plain text node — never raw HTML. */
function appendHighlighted(parent: HTMLElement, text: string): void {
  type Span = { from: number; to: number; className: string };
  const spans: Span[] = [];
  for (const { pattern, className } of HIGHLIGHT_PATTERNS) {
    // Re-create the regex per call — RegExp.lastIndex stickiness with
    // the /g flag would otherwise break re-runs on different strings.
    const re = new RegExp(pattern.source, pattern.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      spans.push({ from: m.index, to: m.index + m[0].length, className });
    }
  }
  spans.sort((a, b) => a.from - b.from);
  let cursor = 0;
  for (const sp of spans) {
    if (sp.from < cursor) continue; // overlap from earlier match — skip
    if (sp.from > cursor) {
      parent.append(document.createTextNode(text.slice(cursor, sp.from)));
    }
    const span = document.createElement("span");
    span.className = sp.className;
    span.textContent = text.slice(sp.from, sp.to);
    parent.append(span);
    cursor = sp.to;
  }
  if (cursor < text.length) {
    parent.append(document.createTextNode(text.slice(cursor) + "\n"));
  } else {
    parent.append(document.createTextNode("\n"));
  }
}

/** Wire the filter input. Called once on first append (lazy — the
 *  input may not exist on first watcher startup if the Output pane
 *  is still building, so we set up on the first appendLine call). */
let filterWired = false;
function wireFilterInput(): void {
  if (filterWired) return;
  const input = document.getElementById(
    "cvm-output-console-filter",
  ) as HTMLInputElement | null;
  if (!input) return;
  filterWired = true;
  input.addEventListener("input", () => {
    filterQuery = input.value.trim().toLowerCase();
    const pre = getPre();
    if (!pre) return;
    for (const el of pre.querySelectorAll<HTMLElement>(".cvm-output__log-line")) {
      applyFilterToElement(el, filterQuery);
    }
  });
}

/** Tag the Output panel's Console tab as having unread content if
 *  the user isn't currently viewing it. main.ts's tab click handler
 *  clears the `--unread` class when the tab becomes active. Lets
 *  users notice that a Mac app has emitted cvm_log output without
 *  having to remember to check the tab manually. */
function markConsoleTabUnread(): void {
  const tab = document.querySelector<HTMLButtonElement>(
    '.cvm-output__tab[data-pane="console"]',
  );
  if (!tab) return;
  // Don't mark unread if the Console tab is already the active one —
  // the user is already looking at the new line.
  if (tab.classList.contains("cvm-output__tab--active")) return;
  tab.classList.add("cvm-output__tab--unread");
}

function ingest(bytes: Uint8Array, reset: boolean): void {
  if (reset) {
    partialLine = "";
    const pre = getPre();
    if (pre) pre.textContent = "";
    appendLine("— cvm console reset —");
  }
  if (!bytes.length) return;

  const text = partialLine + macRomanToString(bytes);
  const lines = text.split(/\r\n|\n|\r/);
  // Last fragment may be incomplete — carry forward.
  partialLine = lines.pop() ?? "";
  for (const line of lines) {
    appendLine(line);
  }
}

/**
 * Show `worker`'s console output. Called by emulator-loader on every boot,
 * since each reboot is a new worker. Lines already in the pane are kept.
 * Returns a stop function for when the worker is torn down.
 */
export function startConsoleWatcher(worker: Worker): () => void {
  partialLine = "";
  // Lazy because the Output pane DOM may still be building at page load.
  wireFilterInput();

  const onMessage = (event: MessageEvent<EmulatorWorkerMessage>): void => {
    if (event.data?.type === "console_data") {
      ingest(event.data.bytes, event.data.reset);
    }
  };
  worker.addEventListener("message", onMessage);
  return () => worker.removeEventListener("message", onMessage);
}
