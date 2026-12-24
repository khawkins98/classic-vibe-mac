/**
 * Build progress window — a Mac OS 8 "File Copy"-style WinBox that
 * surfaces what the Build / Build & Run pipeline is doing while it
 * runs. Without it, the only feedback the user sees is the small
 * status line below the toolbar updating from "Compiling…" to
 * "Mounting disk…" to "Done in Xms"; on a cold-cache first build
 * (60+ seconds) that's invisible while the page sits doing nothing.
 *
 * Listens for `cvm:build-phase` CustomEvents on window:
 *   detail.phase   — "preparing" | "compiling" | "packaging" |
 *                    "mounting" | "booting" | "done" | "error"
 *   detail.label   — optional override for the step label
 *   detail.message — optional sub-message (e.g. error text)
 *   detail.title   — optional override for the window title
 *
 * "done" auto-closes after a short delay; "error" leaves the window
 * open with the last status visible so the user can see what failed.
 *
 * Singleton — re-clicking Build reuses the same WinBox and resets
 * its phase list.
 */

import "winbox/dist/winbox.bundle.min.js";
import { peekFetchMs, isAnyFetchInflight } from "./fetchStats";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const WinBox: any = (globalThis as any).WinBox;

type Phase =
  | "preparing"
  | "fetching"
  | "compiling"
  | "packaging"
  | "mounting"
  | "booting"
  | "done"
  | "error";

interface BuildPhaseEvent {
  phase: Phase;
  label?: string;
  message?: string;
  title?: string;
}

// Ordered list of phases we display. Phases not yet seen render blank;
// the current phase renders with the ⌛ marker; completed phases get
// a ✓ and a "(Xms)" suffix. "error" replaces the current phase's
// marker with ✕ but keeps the list otherwise intact.
const PHASE_ORDER: Phase[] = [
  "preparing",
  "fetching",
  "compiling",
  "packaging",
  "mounting",
  "booting",
];

const DEFAULT_LABELS: Record<Phase, string> = {
  preparing: "Preparing sources",
  fetching: "Fetching toolchain",
  compiling: "Compiling C and Rez",
  packaging: "Packaging MacBinary",
  mounting: "Mounting disk",
  booting: "Booting Macintosh",
  done: "Done",
  error: "Build failed",
};

// "fetching" is driven by a poll of fetchStats rather than by an explicit
// dispatchBuildPhase call: timeFetch() wraps every dynamic-import + binary
// fetch the build pipeline issues, and the buildProgressWindow watches the
// inflight count to flip the line between pending/active/done. This avoids
// having to thread a phase callback through cc1.ts / compilePipeline.mjs.
// On a warm-cache build the count never rises and the line stays "pending"
// then auto-completes when compiling finishes (handlePhase's walk skips it).
const FETCH_QUIESCENT_DEBOUNCE_MS = 200;

interface PhaseState {
  status: "pending" | "active" | "done" | "error";
  startMs?: number;
  durationMs?: number;
  label: string;
}

interface Active {
  wb: { focus: () => void; close: () => void; setTitle?: (s: string) => void };
  phases: Map<Phase, PhaseState>;
  startMs: number;
  elapsedTimer: number | null;
  closeTimer: number | null;
  errored: boolean;
}

let active: Active | null = null;

function ensureWindow(title: string): Active {
  if (active) {
    // Reuse — reset for a fresh build. Three pieces of stale state
    // can otherwise leak from the previous build:
    //   1. the closeTimer (would auto-close mid-new-build)
    //   2. the error message div (would show last build's failure
    //      text under the new build's progress)
    //   3. the elapsedTimer (cleared on the previous done/error;
    //      without re-arming, the elapsed counter freezes at the
    //      previous build's final time)
    if (active.closeTimer !== null) {
      clearTimeout(active.closeTimer);
      active.closeTimer = null;
    }
    const msgEl = document.getElementById("cvm-bp-message");
    if (msgEl) {
      msgEl.textContent = "";
      msgEl.hidden = true;
    }
    if (active.elapsedTimer === null) {
      active.elapsedTimer = window.setInterval(renderElapsed, 100);
    }
    active.phases = newPhases();
    active.startMs = performance.now();
    active.errored = false;
    lastFetchActivityMs = 0;
    lastSeenFetchMs = peekFetchMs();
    active.wb.setTitle?.(title);
    render();
    return active;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wb: any = new WinBox({
    title,
    width: "360px",
    // 300px gives the slow-compile hint room to reveal below the
    // phase list (it appears once Compiling has been active >15s).
    // Empty space when the hint isn't shown is acceptable cost.
    height: "300px",
    x: "center",
    y: 60,
    html: shellHtml(),
    background: "#cccccc",
    class: ["no-min", "no-max", "no-full", "cvm-buildprogress-winbox", "cvm-mac-winbox"],
    onclose: () => {
      if (active && active.elapsedTimer !== null) {
        clearInterval(active.elapsedTimer);
      }
      active = null;
      return false;
    },
  });
  active = {
    wb,
    phases: newPhases(),
    startMs: performance.now(),
    elapsedTimer: window.setInterval(renderElapsed, 100),
    closeTimer: null,
    errored: false,
  };
  lastFetchActivityMs = 0;
  lastSeenFetchMs = peekFetchMs();
  render();
  return active;
}

function newPhases(): Map<Phase, PhaseState> {
  const m = new Map<Phase, PhaseState>();
  for (const p of PHASE_ORDER) {
    m.set(p, { status: "pending", label: DEFAULT_LABELS[p] });
  }
  return m;
}

function shellHtml(): string {
  // Layout mirrors a Mac OS 8 "Copy" dialog: top zone shows the current
  // step in large type with the barber-pole bar; the phase list sits
  // below as a checklist with timing per phase.
  return /* html */ `
    <div class="cvm-buildprogress">
      <div class="cvm-buildprogress__current">
        <div class="cvm-buildprogress__step" id="cvm-bp-step">Starting build…</div>
        <div class="cvm-buildprogress__bar" id="cvm-bp-bar">
          <div class="cvm-buildprogress__bar-fill"></div>
        </div>
        <div class="cvm-buildprogress__elapsed" id="cvm-bp-elapsed">0.0s elapsed</div>
      </div>
      <ul class="cvm-buildprogress__list" id="cvm-bp-list"></ul>
      <!-- Slow-compile reassurance — revealed by renderElapsed() once
           the Compiling phase has been active for >15s. Explains why
           the wait is normal for cold-cache or large projects, and
           gives a "what would actually be wrong" threshold so the
           user knows when to abandon. -->
      <div class="cvm-buildprogress__slow-hint" id="cvm-bp-slow-hint" hidden>
        <strong>Why so slow?</strong>
        <code>cc1.wasm</code> is a 12 MB compiler running in your tab, and
        each .c source needs a fresh Module (it isn't re-entrant). Toolchain
        blobs are cached after first fetch — the next Build of this same
        project finishes in ~1s. Past 3 minutes? Check Build log for errors.
      </div>
      <div class="cvm-buildprogress__message" id="cvm-bp-message" hidden></div>
    </div>
  `;
}

/** Number of seconds the "Compiling" phase must run before we reveal
 *  the slow-compile reassurance hint. 15s is long enough that simple
 *  warm-cache builds (~1-2s) never trigger; short enough that Glypha
 *  (~60-90s cold) shows the hint while the user is still glancing at
 *  the window wondering if it hung. */
const SLOW_COMPILE_HINT_THRESHOLD_S = 15;

function renderElapsed(): void {
  if (!active) return;
  // Poll the fetchStats counter and flip the "fetching" phase state to
  // match what timeFetch() is doing under the hood. See the comment by
  // FETCH_QUIESCENT_DEBOUNCE_MS for why this is poll-driven instead of
  // dispatched explicitly.
  syncFetchingPhase();
  const el = document.getElementById("cvm-bp-elapsed");
  if (!el) return;
  const elapsed = ((performance.now() - active.startMs) / 1000).toFixed(1);
  el.textContent = `${elapsed}s elapsed`;

  // Refresh the in-flight step's running-elapsed counter. We do this
  // surgically (a single querySelector + textContent update) instead
  // of re-running render(), which would rebuild the whole list at
  // 10fps. The data attribute is set on the active step's timing
  // span by render() above.
  const activeTiming = document.querySelector<HTMLElement>(
    '[data-bp-active-timing="1"]',
  );
  if (activeTiming) {
    // Find the matching phase to read its startMs. There's only ever
    // one active phase at a time so a single scan is fine.
    for (const p of PHASE_ORDER) {
      const st = active.phases.get(p);
      if (st?.status === "active" && st.startMs !== undefined) {
        activeTiming.textContent = `${(performance.now() - st.startMs).toFixed(0)}ms`;
        break;
      }
    }
  }

  // Reveal the slow-compile hint once the Compiling phase has been
  // active for >15s. Hide it if we've moved past Compiling (so it
  // doesn't linger through Packaging/Mounting/Booting on the rare
  // cold-cache Build & Run that takes a minute end-to-end).
  const hint = document.getElementById("cvm-bp-slow-hint");
  if (hint) {
    const compiling = active.phases.get("compiling");
    const inCompiling =
      compiling?.status === "active" && compiling.startMs !== undefined;
    if (inCompiling) {
      const compilingSec = (performance.now() - compiling.startMs!) / 1000;
      hint.hidden = compilingSec < SLOW_COMPILE_HINT_THRESHOLD_S;
    } else {
      hint.hidden = true;
    }
  }
}

/** Track the last point in time at which a fetch was either in-flight
 *  or the cumulative fetchMs counter changed. Used to debounce the
 *  active→done transition for the "fetching" phase so a brief gap
 *  between two sequential fetches doesn't ping-pong the UI. */
let lastFetchActivityMs = 0;
let lastSeenFetchMs = 0;

function syncFetchingPhase(): void {
  if (!active) return;
  const fetching = active.phases.get("fetching");
  if (!fetching) return;
  // Don't flip fetching state once we've moved past the compile window
  // — packaging/mounting/booting are downstream of any fetch activity.
  const compiling = active.phases.get("compiling");
  const past =
    compiling?.status === "done" ||
    active.phases.get("packaging")?.status !== "pending" ||
    active.phases.get("mounting")?.status !== "pending" ||
    active.phases.get("booting")?.status !== "pending";
  if (past) return;

  const now = performance.now();
  const inflight = isAnyFetchInflight();
  const cum = peekFetchMs();
  if (inflight || cum > lastSeenFetchMs) {
    lastFetchActivityMs = now;
    lastSeenFetchMs = cum;
    if (fetching.status === "pending") {
      fetching.status = "active";
      fetching.startMs = now;
      // The Compiling line, if any, is still "pending" until fetches
      // quiesce — but if Compiling is already marked active by
      // buildActions.ts firing its phase dispatch, demote it back to pending
      // until fetching finishes so the UI shows them sequentially.
      if (compiling?.status === "active") {
        compiling.status = "pending";
        compiling.startMs = undefined;
      }
      render();
    } else if (fetching.status === "active") {
      // Update the running timing readout in place — render() rebuilds
      // the list every frame which is fine at 10fps.
      render();
    }
    return;
  }

  // No inflight + counter stable: if we were active and the quiescent
  // window has elapsed, mark done and let Compiling resume.
  if (
    fetching.status === "active" &&
    now - lastFetchActivityMs >= FETCH_QUIESCENT_DEBOUNCE_MS
  ) {
    fetching.status = "done";
    if (fetching.startMs !== undefined) {
      fetching.durationMs = now - fetching.startMs;
    }
    if (compiling?.status === "pending") {
      compiling.status = "active";
      compiling.startMs = now;
    }
    render();
  }
}

function render(): void {
  if (!active) return;
  const list = document.getElementById("cvm-bp-list");
  const stepEl = document.getElementById("cvm-bp-step");
  const bar = document.getElementById("cvm-bp-bar");
  if (!list || !stepEl || !bar) return;

  list.innerHTML = "";
  // Current step = the active phase, else the latest completed/errored one.
  let currentLabel = "Starting build…";
  for (const p of PHASE_ORDER) {
    const st = active.phases.get(p)!;
    const li = document.createElement("li");
    li.className = `cvm-buildprogress__item cvm-buildprogress__item--${st.status}`;
    const marker = document.createElement("span");
    marker.className = "cvm-buildprogress__marker";
    marker.textContent =
      st.status === "done"   ? "✓" :
      st.status === "active" ? "⌛" :
      st.status === "error"  ? "✕" : "·";
    const lab = document.createElement("span");
    lab.className = "cvm-buildprogress__label";
    lab.textContent = st.label;
    const timing = document.createElement("span");
    timing.className = "cvm-buildprogress__timing";
    if (st.durationMs !== undefined) {
      timing.textContent = `${st.durationMs.toFixed(0)}ms`;
    } else if (st.status === "active" && st.startMs !== undefined) {
      // Show a running elapsed for the in-flight step; the elapsed-timer
      // tick in renderElapsed() refreshes this every 100ms via the
      // `data-bp-active-timing` lookup below.
      timing.textContent = `${(performance.now() - st.startMs).toFixed(0)}ms`;
      timing.dataset.bpActiveTiming = "1";
    }
    li.append(marker, lab, timing);
    list.append(li);
    if (st.status === "active") currentLabel = st.label + "…";
    else if (st.status === "done" || st.status === "error") currentLabel = st.label;
  }
  stepEl.textContent = currentLabel;
  // Stop the barber-pole animation in terminal states so the UI signals
  // "no more work happening" visually.
  bar.classList.toggle(
    "cvm-buildprogress__bar--idle",
    active.errored ||
      [...active.phases.values()].every((s) => s.status !== "active"),
  );
}

function handlePhase(evt: BuildPhaseEvent): void {
  const isStart = evt.phase === "preparing";
  const title = evt.title ?? "Building…";
  const a = isStart ? ensureWindow(title) : active ?? ensureWindow(title);

  if (evt.phase === "done") {
    // Mark the latest active phase done if any.
    for (const p of PHASE_ORDER) {
      const st = a.phases.get(p)!;
      if (st.status === "active" && st.startMs !== undefined) {
        st.status = "done";
        st.durationMs = performance.now() - st.startMs;
      }
    }
    a.wb.setTitle?.("Done");
    if (a.elapsedTimer !== null) {
      clearInterval(a.elapsedTimer);
      a.elapsedTimer = null;
    }
    render();
    // Auto-close after a short pause so the user can see the final state.
    a.closeTimer = window.setTimeout(() => {
      a.wb.close();
    }, 1200);
    return;
  }

  if (evt.phase === "error") {
    a.errored = true;
    // Mark whichever phase was active as errored.
    for (const p of PHASE_ORDER) {
      const st = a.phases.get(p)!;
      if (st.status === "active" && st.startMs !== undefined) {
        st.status = "error";
        st.durationMs = performance.now() - st.startMs;
      }
    }
    a.wb.setTitle?.("Build failed");
    if (a.elapsedTimer !== null) {
      clearInterval(a.elapsedTimer);
      a.elapsedTimer = null;
    }
    const msgEl = document.getElementById("cvm-bp-message");
    if (msgEl) {
      msgEl.textContent = evt.message ?? "An error occurred during the build.";
      msgEl.hidden = false;
    }
    render();
    return;
  }

  // Regular phase transition: complete any earlier active phase, then
  // mark this one active. Phases can be skipped (Build doesn't use
  // "mounting"/"booting"), so completing-by-walk-the-order works.
  const idx = PHASE_ORDER.indexOf(evt.phase);
  if (idx < 0) return;
  for (let i = 0; i <= idx; i++) {
    const st = a.phases.get(PHASE_ORDER[i]!)!;
    if (i < idx) {
      if (st.status === "active" && st.startMs !== undefined) {
        st.durationMs = performance.now() - st.startMs;
      }
      if (st.status !== "done" && st.status !== "error") {
        st.status = "done";
        if (st.durationMs === undefined && st.startMs !== undefined) {
          st.durationMs = performance.now() - st.startMs;
        }
      }
    } else {
      st.status = "active";
      st.startMs = performance.now();
      if (evt.label) st.label = evt.label;
    }
  }
  render();
}

/** Wire the global event listener once. main.ts calls this at startup. */
export function installBuildProgressWindow(): void {
  window.addEventListener("cvm:build-phase", ((e: Event) => {
    const ev = (e as CustomEvent<BuildPhaseEvent>).detail;
    if (!ev) return;
    handlePhase(ev);
  }) as EventListener);
  // A failure belongs to the project it happened in.
  window.addEventListener("cvm:project-changed", () => {
    if (active?.errored) active.wb.close();
  });
}

/** Helper for buildActions.ts to fire a phase event with minimal ceremony. */
export function dispatchBuildPhase(detail: BuildPhaseEvent): void {
  window.dispatchEvent(new CustomEvent("cvm:build-phase", { detail }));
}
