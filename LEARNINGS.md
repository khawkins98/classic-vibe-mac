# Learnings

A running log of things we've learned building classic-vibe-mac — gotchas,
dead ends, surprises, and decisions worth remembering. The goal is to save
the next person (or future-you) from rediscovering the same lessons.

---

## Key stories — read these first

The handful of entries below are the *meta*-lessons that shape how every
subsequent piece of work on classic-vibe-mac should go. If you're new to
the codebase (or just back after a break) and only have time for one
file, this is the section to read.

They're narrative on purpose: the cost of skipping these isn't "you'll
miss a small gotcha", it's "you'll spend half a day discovering one of
these patterns the hard way and then ship the same fix that would have
been free if you'd known the pattern existed".

### 1. The m68k-runner harness story — *structural checks lie; build the harness early*

We spent ~7 hours one afternoon shipping six PRs that each fixed a real
toolchain bug and each one looked structurally clean to every test we
had — but the binary still silently exited at app launch on the
deployed BasiliskII. Every failure was *structural-pass-but-runtime-fail*.
The deploy-and-eyes-on cycle was 15-30 minutes per iteration; we ran
~10 of them before pivoting to building [a local m68k boot tracer](#2026-05-15--the-m68k-runner-harness-built-late-paid-for-itself-within-an-hour-now-the-backbone-of-toolchain-testing)
(`tools/m68k-runner/`). The MVP took ~90 minutes; it diagnosed the next
bug in its trace within 30 seconds of finishing the build. **General
rule:** when iteration cost is X minutes and you've done it N times
without convergence, tooling that takes N×X minutes to build has already
paid for itself in expected future iterations. We hit that threshold at
N=3 and didn't build until N≈7.

### 2. Ship-to-staging is the boot test — *headless can't simulate the runtime*

Before the harness existed, the only way to know whether a wasm-built
binary would actually run on the embedded BasiliskII was to deploy and
click. Headless Playwright probes of the emulator gave inconclusive
screenshots; structural inspectors passed for every broken binary in
the long chain. [The decision](#2026-05-15--in-browser-c-compile-and-run-ship-to-staging-is-the-boot-test-strategy)
to ship-to-staging-with-eyes was right *given the tooling we had at the
time*, but the right next move was always going to be replacing
ship-to-staging with the harness. **General rule:** when the
verification environment doesn't faithfully simulate the production
runtime, prefer staging-with-eyes over piling more layers onto the test
harness — *but recognise that as a temporary state* and plan the tooling
that closes the loop locally.

### 3. cc1.wasm (and the Retro68 toolchain in general) is not re-entrant

GCC's `main()` mutates static globals (most notably `decode_options`'
"output file already set" flag) and never resets them on exit.
Emscripten can't simulate process re-creation; the heap and statics
persist across `callMain` returns. **A second `Module.callMain([…,
"-o", "/tmp/out.s"])` on the same Module instance sees the prior call's
`-o` state and errors with "output filename specified twice".** This
was silently breaking every Show Assembly compile after the first since
#80 — the asm pane just kept showing stale-but-valid output, so users
didn't notice. [The fix](#2026-05-15--cc1wasm-and-the-retro68-toolchain-in-general-is-not-re-entrant):
instantiate a fresh Module per call; cache the wasm bytes and sysroot
blobs (cheap), not the Modules (expensive but unavoidable). **General
rule:** assume single-shot for C-runtime wasm binaries until proven
re-entrant. The Emscripten wrapper makes the API *look* re-entrant; the
underlying program almost certainly isn't.

### 6. Closed-as-infeasible Epics describe a *path*, not the universal answer — survey alternative paths before locking the closure rationale in as wisdom

Epic #19 ("Full in-browser IDE with C compilation") was closed in 2026-04 after a careful five-reviewer pass that estimated 4-9 engineer-months to port GCC + ld into WebAssembly. The closure rationale was filed into `docs/PLAYGROUND.md` as load-bearing project wisdom. Three weeks later we *shipped the capability* via a different path: wasm-compile Retro68's existing binaries as standalone Emscripten modules and orchestrate them from JavaScript. Total effort: ~2 weeks, not 4-9 months.

The original estimate was **correct about its assumed path** (port GCC's fork/exec model into Emscripten — that genuinely is months of work). It was wrong as universal advice because it didn't survey alternative paths.

**General rule.** When you close an Epic as "infeasible," write the closure rationale as **"path X is infeasible because Y,"** not as **"this capability is infeasible."** And when revisiting: the trigger is **"someone named a different path"**, not **"we have more budget."** Different paths cost an hour of brainstorming to surface; closure-as-conventional-wisdom costs years of stalled capability when the path nobody surveyed turns out to be 10× cheaper.

This entry exists because the closure rationale almost cost us the playground's most exciting capability. If a future reader is staring at a closed Epic and wondering whether it's worth revisiting: **the question to ask is "did the original closure survey the alternative paths?", not "do we have the budget now?"**

### 5. The canonical-build diff is the highest-leverage diagnostic when bypassing the GCC driver — *use it first, not last*

Three days of "structural-pass-but-runtime-fail" bug-hunting on the in-browser C pipeline (cv-mac #82–#92, wasm-retro-cc#22–#26) culminated in a type-3 in production with no obvious cause. After 7+ deploy-and-eyes cycles and a Musashi harness that couldn't see past Retro68Relocate's first Toolbox call, the actual fix took **45 minutes** once we did the right diagnostic: pull the Retro68 docker image, run `m68k-apple-macos-gcc -v -save-temps -Wl,--verbose hello.c -o hello` on a known-working hello.c, and diff its tool invocations against ours.

**The fix was a single missing ld flag: `--emit-relocs` (`-q`).** Without it, ld applies relocation records in place and discards them — Elf2Mac then converts an ELF with no `.rela` sections into empty 2-byte 'RELA' resources, leaving libretrocrt's runtime relocator with nothing to apply. Any cross-segment pointer in the final binary still references its ELF virtual address (0x0000xxxx instead of the loaded 0x002000xx), and the first cross-segment call lands in low memory → type-3 address error at app launch.

The canonical build's collect2 invocation has `-elf2mac -q -undefined=_consolewrite` plain in plain sight — flags we'd never inferred from first principles. Comparing ELF sections via `objdump -h` showed the smoking gun: canonical had `RELOC` flag on `.code00001`/`.code00002`/`.data`, ours didn't. Comparing the resulting RELA resources via the m68k-runner harness made it visible-at-a-glance: canonical RELA 1 = 230 B (real relocations), ours = 2 B (empty terminator).

**General rule.** When you bypass the GCC driver (no CMake, no `m68k-apple-macos-gcc`, no `collect2`), you are off the documented path. The driver isn't a thin wrapper — it carries dozens of implicit flags, default library lists, link-script choices, and a post-processor wrapper for `Elf2Mac`. No published recipe describes "run cc1, as, ld, Elf2Mac as separate wasm modules from JS" because nobody had done it before us. **In that situation, the GCC driver's `-v` output IS the canonical recipe.** A 45-minute Docker pull + `gcc -v` capture + side-by-side diff is worth more than 10 deploy-and-eyes cycles.

This entry exists because we *didn't* do this first. We spent days bisecting one symptom at a time, each fix landing legitimately but failing to close the loop, because no individual fix would have closed the loop — the canonical recipe had several flags we were missing simultaneously. **Next time you're in a bypass situation: run the canonical build first.** Diff against ours. Treat every delta as a hypothesis. The fix that actually closes the loop is probably one of those deltas.

### 4. PROVIDE() in a Retro68 ld script silently overrides input-object symbols

Retro68's stock ld scripts (both `retro68-flat.ld` and the multi-seg
script Elf2Mac generates dynamically) define `_start` via `PROVIDE(_start
= .);` as a "fallback to a safe spot" — a bare `RTS`. The intent is
that when an input object defines `_start`, PROVIDE skips. In practice,
on bare-ld + `-T script` invocations (vs the compiler-driver path
that Retro68 normally uses), **PROVIDE wins even with `start.c.obj`
explicitly linked** — the script's PROVIDE fires during section
evaluation before archive scanning has fully unified symbols, and the
trampoline's `LONG(_start - _entry_trampoline - 6)` resolves to the
fallback's address. App launches, trampoline `RTS`-es to the fallback's
single-byte function, app exits without ever calling `main`.

We hit this **twice** — once on the [flat
script](#2026-05-15--link-startcobj-first-before-any-archive-else-main-never-runs)
(fixed in PR [#86](https://github.com/khawkins98/classic-vibe-mac/pull/86)
/ [wasm-retro-cc#23](https://github.com/khawkins98/wasm-retro-cc/pull/23))
and again on the multi-seg copy (which had the same PROVIDE line; fixed
in PR [#90](https://github.com/khawkins98/classic-vibe-mac/pull/90) /
[wasm-retro-cc#25](https://github.com/khawkins98/wasm-retro-cc/pull/25)
after the harness pinpointed the trampoline offset). **General rule:**
when patching a Retro68 ld script in your toolchain, **audit every ld
script in the bundle for the same `PROVIDE(_start)` line** — don't
assume the fix to one carries over to the others.

### 7. Three short process patterns from the 2026-05-14 pivot

Salvaged from issue #64 (the old cross-repo roadmap tracker, now
closed) before its body went into archive. Generic enough to apply
beyond the specific incident that produced them:

**(a) CI verification should fail on the same property the runtime fails on.** Our original CI guard for the PCC pipeline checked "type=APPL, rsrc>0" — those properties held even on a broken binary. The runtime failure mode (any Toolbox call destabilises the system) was downstream of structural shape. Once we replaced the guard with "below_a5 > 0 + DATA + RELA exist," CI started failing on the right property. **Rule:** when CI passes but runtime fails, the CI guard isn't watching the property that actually matters. Tighten the guard to fail on the same shape the runtime is sensitive to.

**(b) Don't infer infrastructure from screenshots — read the integration source instead.** A 2026-05-14 round-trip on the wrong-emulator hypothesis was triggered by reading a disk-volume label ("Mini vMac Boot") as the emulator's identity. The actual emulator (BasiliskII) was a one-grep find away in `emulator-worker.ts`. **Rule:** when in doubt about what something *actually is*, read the code that integrates it, not the visual artifact.

**(c) Three fixes that each shift the failure mode without flipping the outcome is a strong pivot signal.** On the archived PCC pipeline (wasm-retro-cc Phase 1), three legitimate bugs were found and fixed (PRs #5/#6/#7) — each fix moved the failure from type-3 to CHK to type-10 depending on heap state, but no fix produced a working binary. After the third, we pivoted to Phase 2 (Retro68 GCC → WASM) instead of pursuing a fourth fix. **Rule:** when you've shipped multiple correct individual fixes and the failure keeps shifting without converging, that's evidence the structural approach is wrong, not that the next bug is the last one. Don't let three justified fixes in a row become five. The same pattern recurred in cv-mac #82–#97 — see Key Story #5 for the resolution (canonical-build diff). The pattern is general.

(Process notes that overlap with Key Stories above and aren't repeated here: "compare against known-working reference" — see Key Story #5; "bisect probes pay for themselves even when they fail" — implicit in Key Story #1's harness story.)

### 8. WinBox over CSS grid — *layout is a window manager, not a stylesheet*

The IDE shipped its first cut as a CSS grid (#104 Phase 2): four
fixed cells, beveled chrome via `.window`, a "Show editor" checkbox
to collapse the editor column. It looked Mac-OS-8 but the chrome was
a lie — titlebars weren't draggable, borders weren't resize handles,
clicking didn't raise.

When we layered WinBox in (#119) for the floating palettes (Help /
Preferences / picker / build-explainer), the contrast was loud:
those windows behaved like real Mac windows; the four "docked"
panes behaved like styled `<section>` elements. Two systems pretending
to be the same idiom.

The fix (#122) was to make the docked panes WinBox windows too,
positioned at startup to *tile* the viewport but free to be moved /
resized / raised / shaded thereafter. The "Show editor" pref
became redundant — drag the editor pane off-screen if you want it
out of the way — so we ripped it out. The CSS grid rules went with
it. Net: −85 CSS lines and the whole IDE now obeys a single window-
manager idiom.

**Rule:** when you reach for `display: grid` to lay out windows
that should *feel* like windows, you're at a fork in the road.
Either commit to non-draggable docked panels (and don't render
fake titlebars on them), or commit to a window manager and treat
the initial layout as just one starting position. Picking both is
how you end up with chrome that promises behaviour it can't deliver.

### 9. Sample shelves climb in Toolbox surface, not in scale

When the wasm-shelf had four entries — `wasm-hello`, `wasm-hello-multi`,
`wasm-hello-window`, `wasm-snake` — the natural pull was to add the
next sample by *making the existing ones bigger*. A windowed multi-file
multi-`.r` "Hello, World!" with menus. Then one with a status bar.

We almost did that, then pivoted on a review-pass observation: a
sample shelf is most valuable when each entry picks a *distinct
Toolbox surface*, not when each entry adds another feature to the
same surface. The wasm-shelf grew from 4 → 13 entries on 2026-05-16
(textedit / notepad / calculator / scribble / scrollwin / patterns /
bounce / dialog / sound added) and each one exists because it
exercises something nothing else does:

- `wasm-textedit` — TextEdit handle + edit-loop primitives
- `wasm-notepad` — MBAR + MenuSelect + system scrap (Cut/Copy/Paste)
- `wasm-calculator` — hand-drawn buttons + PtInRect hit-testing
- `wasm-scribble` — StillDown / GetMouse / LineTo (the IM ch. 1 loop)
- `wasm-scrollwin` — NewControl + TrackControl with live actionProc
- `wasm-patterns` — 8x8 Pattern bitmaps + FillRect + system patterns
- `wasm-bounce` — offscreen BitMap + CopyBits double-buffer
- `wasm-dialog` — DLOG + DITL ModalDialog with editable text field
- `wasm-sound` — SysBeep — Sound Manager's simplest entry-point

A second-order benefit: when the shelf is a coverage matrix, *gaps*
become first-class artefacts. `src/app/README.md` ships a "Coverage
gaps worth filling next" list — every PR that ships a sample retires
a gap row and may surface a deeper one. The next contributor doesn't
have to invent a sample idea; they pick a row.

**Rule:** when you're sizing the Nth sample app in a learning shelf,
ask "what API surface does this teach that the existing N-1 don't?"
If the honest answer is "more of the same surface, just elaborated",
the right move is either (a) extend an existing sample with the
elaboration, or (b) skip the sample and pick something on the gap list.

The same review surfaced a corollary: at the 9-sample mark there were
~320 lines of duplicated boilerplate (Toolbox init + standard
inGoAway / inDrag arms + drag-bounds rect) across the shelf. By the
13-sample mark that count is closer to 450 lines, and the case for a
`wasm-common.h` helper is correspondingly stronger — but the helper
is *only* worth pulling once the shelf reads as a coverage matrix.
Otherwise factoring out boilerplate from arbitrarily-shaped samples
just hides the variation that does exist. Shelf first, shared header
second.

### 10. Closed-as-X-shipped-via-Y — when the premise is the bug

[cv-mac #280](https://github.com/khawkins98/classic-vibe-mac/issues/280)
sat open for a week framed as "asset-handling architecture: fork
composition + multi-leaf HFS catalog + (optional) asset encoders." The
trigger was Glypha III's 2.7 MB upstream `.r` file failing to compile
in-browser. We shipped three real PRs of fork-composition
infrastructure ([extractor #284](https://github.com/khawkins98/classic-vibe-mac/pull/284),
[merger #285](https://github.com/khawkins98/classic-vibe-mac/pull/285),
[`precompiledForkAssets` wiring #286](https://github.com/khawkins98/classic-vibe-mac/pull/286))
on the assumption that "wasm-rez can't handle this input, so we need
a separate path that doesn't go through it."

After #286 landed, the user asked one question — *why do we need a
bin to extract from? why can't we just compile the source code and
assets?* — and that single sentence reframed the whole investigation.
The actual root cause was a 64KB Emscripten stack overflow in
wasm-rez's recursive evaluator on left-leaning CONCAT trees (the
parser produces a deep AST for long sequences of `$"..."` hex
literals). Fixed in
[one line](https://github.com/khawkins98/classic-vibe-mac/pull/287)
— `-sSTACK_SIZE=8388608` in `tools/wasm-rez/CMakeLists.txt`.
Glypha's full upstream resource fork now compiles in-browser in
~230 ms and the game plays cleanly via the source path. The
fork-composition infra stays as scaffolding, but no current sample
needs it.

The diagnostic that should have run *first* — generate a synthetic
input progressively larger and bisect until it fails — would have
isolated the parser-stack issue in ~10 minutes. We didn't, because
"vendored 3rd-party `.r` won't compile" *felt* like an inherent
limit, so we built around it instead of into it. Three PRs of
plumbing later, the question that surfaced the real cause was about
the *shape of the work*, not the work itself.

**Rule:** when a feature is closed/blocked because "the obvious path
doesn't work," explicitly survey alternative paths through the same
goal — even the ones that sound the same as the obvious one but
with one variable different — before committing to infrastructure
that routes around it. The user's question was "why can't we
compile the source?", and the honest answer would have been "we
think we can't, but we haven't actually bisected to find the
ceiling." That's the missing diagnostic. (See Key Story #6 — same
pattern at a different layer.)

### 11. Distill the recipe while the context is fresh

The Glypha closeout ([#287](https://github.com/khawkins98/classic-vibe-mac/pull/287)
→ [#288](https://github.com/khawkins98/classic-vibe-mac/pull/288)
→ [#289](https://github.com/khawkins98/classic-vibe-mac/pull/289)
→ [#290](https://github.com/khawkins98/classic-vibe-mac/pull/290)
→ [#291](https://github.com/khawkins98/classic-vibe-mac/pull/291)
→ [#292](https://github.com/khawkins98/classic-vibe-mac/pull/292)
plus [#294 toolkit](https://github.com/khawkins98/classic-vibe-mac/pull/294),
[#295 vendoring recipe](https://github.com/khawkins98/classic-vibe-mac/pull/295),
[#297 ALRT fix + audit-wasm-rez](https://github.com/khawkins98/classic-vibe-mac/pull/297),
[#298 stale-modal fix](https://github.com/khawkins98/classic-vibe-mac/pull/298),
[#299 audit-wasm-e2e](https://github.com/khawkins98/classic-vibe-mac/pull/299))
produced three reusable artefacts that wouldn't exist if we'd just
shipped #292 and moved on:

1. **`scripts/splice-bin.mjs`** — offline reproducer of the browser's
   `spliceResourceFork`. Lets you inspect what's in the spliced .bin
   without spinning up a tab. Came out of a one-off Node script at
   `/tmp/splice-glypha.mjs` that ruled out a hypothesised splice bug
   in 5 minutes; promoted to `scripts/` after the fix landed.
2. **`scripts/audit-wasm-e2e.mjs`** + `audit-wasm-rez.mjs` — local
   pre-push checks that run the full `.c + .r` compile path for one
   sample or all of them in ~5 seconds. The malformed-ALRT bug in
   #297 would have been caught here before #296 ever merged if the
   audit had existed at the time.
3. **`docs/DEBUGGING-VENDORED-APPS.md`** + `VENDORING-A-MAC-APP.md` —
   the recipe + the happy-path companion. The next person bringing
   a third-party period app onto the shelf has both halves of the
   playbook visible without rediscovering them.

None of these existed in the original bug closeout. They came out
of explicit "what's transferable?" conversations *after* the fix
shipped — typically one round of "the next person debugging this
will want X" → 30 minutes of refactoring/writing → ship as a
separate small PR.

**Rule:** after closing a meaty issue, before context evaporates,
ask: *what would the next person debugging this same shape want?*
The recipe distilling that yields outsized leverage. Three days
later you'd remember the fix; one month later you'd have to read
the PR chain again to remember why the fix was that fix. The
recipe captures the shape, not just the fact.

The corollary: the toolkit PRs above were all single-PR-scope each.
Distilling-the-recipe doesn't mean writing a 1000-line framework;
it means promoting the script you already wrote and the recipe you
already followed into named, findable artefacts.

### 12. Parallel sweeps need an integration pass — and a way to verify without the emulator

The 2026-09 cleanup ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358))
ran nine agents in parallel, each on its own branch in an isolated
git worktree: sample fixes, HFS / resource-fork bugfixes, worker
hardening, a11y, lazy-loading, dead-code removal, docs. Isolation meant
no agent could trample another's working tree, and each branch stayed
small enough to review on its own.

What isolation can't give you is a view of how the branches interact,
or of failure modes that only show up in the deployed system. Those came
from a separate integration-review pass over the merged
`agent/integration` branch. It caught two things no per-branch review
flagged: the newly lazy-loaded build chunk 404s in any tab that outlives
a Pages redeploy, and the hardened relay's new 1008 policy close met a
client that retried every close forever. Both were small fixes once
seen (#358), and both would have shipped without that pass.

The other enabler was headless verification. The samples agent changed
C in 13 samples without booting BasiliskII once, because
`scripts/audit-wasm-samples.mjs` (and `audit-wasm-e2e.mjs`) run the real
in-browser toolchain from Node in seconds. **General rule:** fan-out
work only scales if each agent can check its own output locally (build
that check first, as in Key Story #1), and if someone reviews the
merged result as a whole, not just each branch.

---

## How to use this file

- Add an entry whenever you hit something non-obvious: a quirk of Retro68, a
  CORS issue with the Infinite Mac CDN, an HFS tool that didn't behave as
  expected, a System 7 API gotcha, etc.
- Date each entry. Group by topic when patterns emerge.
- **If the lesson is foundational to *how* you'd debug things, not just
  one specific fix, also write it as a narrative under "Key stories"
  above.** Examples: "we should have built tooling earlier", "structural
  checks lie about behaviour", "this whole class of bug recurs".
- Keep regular entries short — a paragraph or two. Link to commits, PRs,
  or external docs for depth.
- It's fine to record negative results ("tried X, didn't work because Y").
  Those are often the most valuable.

## Format

```
### YYYY-MM-DD — Short title
**Context:** what we were trying to do
**Finding:** what we learned
**Action:** what we did about it (or chose not to)
```

For "Key stories" entries, drop the strict Context/Finding/Action
structure and write narrative paragraphs — they're memos to future-you,
not bug reports.

---

## Entries

### 2026-12-23 — The Mac samples the mouse; the browser sends events

BasiliskII's input buffer holds one pointer position and one button state,
and the Mac looks at them about 60 times a second. Two things got lost:

- A press and release in the same hand-off merged into "released", so
  instant clicks (trackpad taps, automated tests) did nothing.
- A press sent together with a move landed where the pointer *was*. The
  first click of a double-click hit the desktop, so the disk was only
  selected. Touch taps always do this, since there's no hover first.

`emulator-input.ts` now sends moves and button changes separately and at
least 40 ms apart, counted from when the Mac takes the last one: a slow disk
read can hold it up for longer than that. When driving the Mac from a script, expect the same.

### 2026-12-23 — `worker.terminate()` leaves the old Mac running for ~2 s, with its network cut

After a quick reboot, Chromium logged a dozen aborted disk reads. They came
from the *old* worker: Chromium gives a terminated worker about two seconds
before killing it, and every synchronous XHR in that window fails at once.
The new Mac was fine. Check which worker logged something
(`ConsoleMessage.worker()` in Playwright) before chasing an error around a
reboot.

The real bug was next to it. A failed read returned a block of zeros and
cached it, so one network blip silently corrupted the running Mac's disk.
`chunk-fetch.ts` now retries, then stops the Mac with an explanation. Never
answer a failed read with made-up data.

### 2026-12-23 — "We don't know" must mean "keep the user's file"

The post-deploy sample refresh treated a stored file with no seed hash as
untouched and replaced it. But `.zip` imports and hand-over links store files
without one, so the user's own work was swapped for the stock sample. No seed
hash now means *preserve*; only content we can prove we seeded is refreshed.
A red-team review found it; every test had used files with a seed hash.

### 2026-12-23 — The Debug Console never worked on the real emulator
**Context:** A fake-worker test showed the Console dying after a reboot. With that fixed it was still empty on a real boot, first or second.
**Finding:** Three faults hid behind each other. (1) Once BasiliskII's main loop starts, the worker never returns to its event loop, so `poll_console` messages were never read; messages *from* the worker still get out. (2) Infinite Mac's core names the extfs volume "The Outside World", not "Unix", so `cvm_log()` had been failing silently. (3) A file the Mac creates on that volume isn't visible straight away: `HCreate` and `HOpen` return -43, and a second `HCreate` empties it.
**Action:** The worker creates the log before boot and pushes new text from its per-frame callbacks; `cvm_log.h` uses the right volume and truncates instead of deleting. Don't add a `postMessage` *to* the running worker: use the SharedArrayBuffer or push. A fake emulator proves the page's side only, so boot the real one after touching the bridge.

### 2026-09-24 — Hand-counted Pascal-string length bytes drift: 16 were wrong across the samples
**Context:** Toolbox-correctness sweep over the `wasm-*` teaching samples
(#358). Several samples spell Pascal strings as explicit
arrays — `unsigned char l1[] = { 29, 'M','o','d','a','l',… };` — instead
of `"\p…"` literals.
**Finding:** 16 of those length bytes didn't match the character count.
Both directions bite, and neither produces a compiler warning:
  - **Too large** (dialog `l2` said 38 for 34 chars, plus notepad/wordpad
    starter text and the color sample's title): `DrawString` / `TESetText`
    read past the end of the array and draw whatever stack bytes follow.
  - **Too small** (cursor hint said 24 for 26 chars): text silently
    truncated.
The arrays drift because someone edits the characters and forgets the
count, and nobody reviews a 29 against a list of 31 quoted letters.
**Action:** Fixed all 16. For new code, prefer `"\p…"` literals (the
compiler counts). Where an array is unavoidable (e.g. a file-scope
`Str63`), count mechanically — `strlen` in a scratch script or `sizeof
arr - 1` — never by eye. The same sweep found `label[9]` writing one byte
past a 9-byte array in wasm-multiwin; `label[label[0]]` is the idiom.

### 2026-09-24 — HFS catalog dir record: `dirMdDat` is at +14, not +12
**Context:** `hfs-patcher.ts:bumpRootDirValence` refreshes the root
directory's modification date after adding a file (#358).
**Finding:** In the cdrDirRec data area, `dirCrDat` is +10..13 and
`dirMdDat` is +14..17. The patcher wrote the new mod date at +12, which
straddles both fields: it clobbered the low half of the creation date
and the high half of the modification date. The disk still mounted and
`hls` was happy, so nothing flagged it. Same family as the
`dataOff = rec0 + 12` bug in the "HFS volume name lives in three places"
entry below — a hardcoded offset that looked plausible.
**Action:** Write at `dataOff + 14`; a unit test in
`tests/unit/hfs-patcher.test.mjs` now pins both date fields. Check field
offsets against IM:Files (or hfsutils' `libhfs`) rather than by counting
from the previous field in your head.

### 2026-09-24 — Resource map: the type count is the first word *of the type list*, not a fixed `map+28`
**Context:** `resourceForkMerger.mjs:decodeResourceFork` (#358).
**Finding:** The decoder read `numTypes - 1` from `mapOff + 28` but read
the type entries relative to `mapOff + typeListOffset`. Those only agree
when the type-list offset is the canonical 28, which is what Rez and our
own encoders emit, so every test fork passed. Per IM: More Macintosh
Toolbox, the count is the first field *of* the type list. A fork with a
non-canonical type-list offset (e.g. one written by another tool) decoded
with a garbage type count.
**Action:** Read the count at `typeListStart`. Regression test added in
`tests/unit/resource-fork-merger.test.mjs` with a deliberately
non-canonical fork. General point: when a format stores an offset to a
structure, read *everything* in that structure through the offset, even
fields that "always" sit at the same place.

### 2026-09-24 — Two resource-fork mergers, same name, opposite precedence
**Context:** Reading both merge paths during the #358 sweep.
**Finding:** There are two functions called `mergeResourceForks`:
  - `build.ts` (private, two-arg, from the Path C era): **second fork
    wins** on `(type, id)` collision — `forkB` is the user's `.r` output.
  - `resourceForkMerger.mjs` (exported, N-ary, #285): **first fork
    wins** — callers pass the user's fork first.
Both implement "user wins", but through opposite argument orders. Anyone
who swaps one for the other, or passes arguments in the order the other
one expects, silently inverts precedence and ships upstream resources
over the user's edits.
**Action:** None in code yet; flagged here. If you touch either, check
which one you're calling and which argument is the user's fork. Folding
the `build.ts` copy into the `.mjs` one would remove the trap (see the
"N independent copies of one thing" entry).
**Update (2026-09-24): consolidated.** `build.ts` now calls
`resourceForkMerger.mjs` and its private parser/merger is gone.
Precedence is an explicit option, `mergeResourceForks(forks,
{ onConflict: "first" | "last" })`, default `"first"` so existing callers
are unchanged; `spliceResourceFork` passes `[base, user]` with `"last"`.
The two implementations also differed in layout: `build.ts` sorted IDs
within a type, copied the fork header into the map header, kept the base
fork's map attributes, and let a later duplicate `(type, id)` *within one
fork* win; the `.mjs` did none of these. The shared encoder now uses the
`build.ts` layout (and `onConflict` also governs in-fork duplicates), so
the spliced MacBinary of all 24 `wasm-*` samples hashed identically
before and after. Output of direct `.mjs` callers (`splice-bin.mjs`,
precompiledForkAssets) changed layout only, not content. One deliberate
tightening: a 1-15 byte fork now throws instead of silently counting as
empty (a 0-byte fork is still empty).

### 2026-09-24 — Node 24's default stack is too small for wasm-rez on Glypha's `.r`
**Context:** `tests/unit/wasm-rez-stack.test.mjs` passed on Node 20/22
and failed on Node 24 (#358).
**Finding:** The wasm-rez fix in #287 raised the *Emscripten* stack to
8 MB, but wasm frames also count against the *host* (V8) stack. Node
24's default V8 limit (~984 KB) is exhausted by the recursive evaluator
on Glypha's 2.7 MB `.r`. So there are two stack ceilings, and fixing the
inner one doesn't lift the outer.
**Action:** The test spawns `process.execPath --stack-size=2000` (2 MB,
well under the 8 MB OS main-thread stack). Browsers have their own V8
stack limit that we don't control; if a very large vendored `.r` fails
in-browser with a stack overflow while the Node audit passes, this is
the first suspect.

### 2026-09-24 — Build / Build & Run: disable the buttons *before* the first `await`
**Context:** Fast double-click on Build (or Build then Build & Run)
started two overlapping builds (#358).
**Finding:** Both handlers awaited `flushSave()` before disabling their
buttons, so the second click landed inside that await window. Each
handler also disabled only its own button, and Build's `finally`
re-enabled everything while a Build & Run was still running.
**Action:** A shared in-flight flag, claimed synchronously, and both
buttons disabled before the first `await`. General rule for any async
click handler: the guard has to be set on the same tick as the click;
anything after an `await` is already too late.

### 2026-09-24 — Lazy-loaded Vite chunks 404 in tabs that outlive a Pages deploy
**Context:** #358 moved the build pipeline (cc1 driver, Rez, HFS
patcher, fork splicers) and JSZip into lazily-imported chunks to shrink
the entry bundle.
**Finding:** Chunk filenames are content-hashed. A tab opened before a
GitHub Pages redeploy still holds the old entry bundle, which asks for
the old chunk hash. That file no longer exists, so the first Build after
a deploy fails with the unhelpful "Failed to fetch dynamically imported
module". This deploys often, so it isn't an edge case.
**Action:** `loadBuildPipeline()` in `editor.ts` catches the import
failure and rethrows "the playground may have been updated since this
tab opened — reload". Any new dynamic `import()` on a user-triggered
path needs the same wrapper.

### 2026-09-24 — Adding a sample means four registrations, not one
**Context:** Rewriting `src/app/README.md` for the wasm-only shelf (#358).
**Finding:** A new sample has to be registered in four hand-maintained
places. Miss one and it fails quietly rather than loudly:
  1. `src/app/wasm-<name>/` — the source directory.
  2. `SEED_FILES` in `src/web/vite.config.ts` — not a glob; an unlisted
     file isn't copied to `public/sample-projects/` and the playground
     can't load it.
  3. `SAMPLE_PROJECTS` in `src/web/src/playground/types.ts` — without it
     the project doesn't exist in the IDE.
  4. `PICKER_ENTRIES` in `src/web/src/projectPicker.ts` — without it the
     picker falls back to the bare label (several samples currently do).
Then run `npm run audit:wasm-e2e -- wasm-<name>`.
**Action:** Documented as a checklist in `src/app/README.md` ("Adding a
sample"). A single manifest would remove the drift risk; not done yet.
**Update (2026-09-24):** Step 2 is gone. `vite.config.ts` now
auto-discovers seed files: every `src/app/wasm-*/` file ending in `.c`,
`.h`, `.r` or `.rsrc.bin` is seeded, minus an explicit `SEED_EXCLUDES`
set (currently just `wasm-debug-console/cvm_log.h`). The output file set
was diffed before and after the change and matched byte for byte. A
missing `PICKER_ENTRIES` blurb now falls back to the label plus the file
list, and every current sample has a blurb.

### 2026-09-24 — Ethernet relay on Durable Object hibernation: in-memory state doesn't survive
**Context:** Hardening `worker/ethernet-zone.ts` (#358).
**Finding:** Switching to the WebSocket Hibernation API
(`ctx.acceptWebSocket(server)` plus the `webSocketMessage` /
`webSocketClose` handlers) means the DO can be evicted from memory while
sockets stay open, so idle zones stop billing for duration. Anything
kept in instance fields is gone after a wake-up. Per-socket state that
must persist (the MAC address) goes in `ws.serializeAttachment()` and is
read back with `deserializeAttachment()`. The per-socket rate-limit
token buckets are deliberately in-memory: they reset on hibernation,
which is harmless because a socket idle long enough to hibernate would
have a full bucket anyway.
**Action:** Documented inline and in `docs/NETWORKING.md`. Related
client fix: the relay closes with code **1008** on a bad MAC, and the
client used to retry that forever. `ethernet-provider.ts` now stops
reconnecting on 1008 (retrying a policy rejection can't succeed).

### 2026-05-15 — The m68k-runner harness: built late, paid for itself within an hour, now the backbone of toolchain testing

**Context.** From the morning through afternoon of 2026-05-15 we shipped six PRs (cv-mac #82–#88, wasm-retro-cc #22–#25) attempting to make wasm-built `.bin` files actually boot in BasiliskII. Each one fixed a real bug — cc1 re-entrancy, missing `start.c.obj`, PROVIDE overrides, missing libgcc, missing SIZE resource, flat-vs-multi-seg ld script — and each one looked structurally clean to every test we had: `inspect_macbinary.py` passed, `npx playwright test` was green, `npx tsc --noEmit` was clean, the bundle deployed without warnings. The bug only revealed itself when Ken hard-refreshed the deployed Pages site, double-clicked the WasmHello app, and described what he saw on screen — a 15-30 minute round trip per iteration. We ran ~10 of those.

**The trap.** Every failure was *structural-pass-but-runtime-fail*. The toolchain produced a binary whose shape — type, creator, CODE 0/CODE 1 byte layout, resource fork header magic, jump table size, A5 world dimensions — looked right at every layer except *did the CPU actually do something useful when this was launched on a real Mac*. None of our checks tested that.

By PR #87 we'd already been bitten three times in a row by this pattern. We should have built the harness then. Instead the sunk-cost logic of "the next fix is probably the one" kept the deploy-and-eyes-on cycle going. Each individual fix felt close enough to the answer that building tooling felt like overhead.

**The trigger.** When Ken asked "is there no way to simulate building binaries on our local and simulating execution without having to actually go through this whole loading them up inside of an emulator?" — and followed up explicitly with "should we pivot to local testing now?" — that broke the inertia. We parked the live debugging, filed [cv-mac #89](https://github.com/khawkins98/classic-vibe-mac/issues/89) with the full design rationale, and built the MVP in ~90 minutes.

**Build vs. payoff.**

  - Vendored [Karl Stenerud's Musashi](https://github.com/kstenerud/Musashi) (~4.4 MB of MIT-licensed 68k CPU emulator) + `softfloat/`.
  - Wrote `tools/m68k-runner/runner.c` — 240 lines that parse MacBinary II, set up an A5 world from CODE 0, point the m68k PC at the entry trampoline, run for a cycle budget, and log every instruction + every A-line trap.
  - Configured Musashi's `M68K_INSTRUCTION_HOOK = M68K_OPT_SPECIFY_HANDLER` so the per-instruction callback links directly into our hook.
  - `make` builds in ~5 seconds. `./m68k-run path/to/hello.bin --trace --max=100` runs in milliseconds.

**Round 1.** First binary I ran through the harness — the freshly-deployed multi-seg bundle, the one whose eyes-on test showed silent-exit — produced this trace within seconds of finishing the build:

```
[trace] 00200006  6100    sp=00ffffec [sp]=0020000a   ← BSR pushes return addr
[trace] 0020000a  0697    sp=00ffffec [sp]=00200010   ← ADDI added 6 (PROVIDE
                                                          fallback offset),
                                                          should have been 0x258c
[trace] 00200010  4e75    sp=00fffff0 [sp]=00000000   ← RTS pops 0 (not _start)
[trace] 00000000  00ff    sp=00ffffec [sp]=27000000   ← PC = 0, executing garbage
```

That trace immediately revealed: the multi-seg ld script's `PROVIDE(_start = .)` line was *still* winning over libretrocrt's `_start`, the same bug wasm-retro-cc#23 patched in the flat script but didn't repeat in the multi-seg copy. **The harness paid for its build cost (~90 min) on its first run** — what would have been the next 30-minute eyes-on cycle became 30 seconds.

**Forward value.** Every subsequent toolchain change can now be Musashi-tested before any deploy. Future Retro68 upgrades, ld script changes, libgcc updates, SIZE-resource changes, even C++-runtime additions — all become testable against a known-good baseline trace in seconds. The deploy-and-eyes-on loop is still ground truth for "does it visibly do the right thing on the user's screen" (we wouldn't catch a `DrawString`-to-wrong-port bug without it), but it's no longer the *only* loop. The harness rules out 80%+ of the failure space before we burn a deploy on it.

**The general rule for next time.** When iteration cost is **X minutes** and you've done it **N times** without convergence, tooling that takes **N × X minutes** to build has already paid for itself in expected future iterations. Don't wait until N is much larger. We hit that threshold around N=3 (PR #87) and didn't build until N≈7. The cost of *not* building tooling compounds non-linearly with how many distinct bug layers exist — each new layer was undetectable until the previous one was fixed, so the first ~4 PRs felt like they should have closed the loop but the 5th, 6th, and 7th were the ones that actually mattered, and we couldn't tell which would be the last from the inside.

**Auxiliary benefits** that emerged from this build:

  1. **Traces are the dispositive evidence in PR descriptions.** [wasm-retro-cc#25](https://github.com/khawkins98/wasm-retro-cc/pull/25)'s body has 4 lines of trace showing exactly which instruction goes wrong — far more informative than "binary still crashes type-3" or "still silent exit", and lets a reviewer audit the fix without needing to run anything.
  2. **The harness surfaces audit gaps.** Building the harness *and asking it* "what does CODE 1's trampoline immediate look like?" immediately revealed that the multi-seg script also had the PROVIDE trap. Without the trace, that script would have remained the suspect-but-unverified piece for another deploy cycle.
  3. **The Musashi-MVP exit reasons map cleanly to "where in startup we got":** *trampoline jumps to PC=0* means PROVIDE won; *Retro68Relocate range fault* means relocations are broken; *trap @ InitGraf* means we're past startup and into Toolbox. Each is a distinct, immediately-actionable signal.

**Mature state.** Today's MVP has no Toolbox stubs (A-line traps are logged and skipped), no LoadSeg, no Process Manager — sufficient for startup-time diagnosis (the failure modes that motivated the build), insufficient for full behavioral checks. [cv-mac #89](https://github.com/khawkins98/classic-vibe-mac/issues/89) tracks the expansion list: LoadSeg stub, the ~12 most-used Toolbox traps, a minimal heap simulator, OCR-like assertions on captured `DrawString` calls. Each expansion is opportunistic — pulled in when a concrete bug needs it, not built speculatively.

**This entry is the story of the harness because the *meta*-lesson matters more than the bug-by-bug LEARNINGS above.** If a future agent reads only one entry in this file before starting toolchain work, this one should be it: **build the harness early; structural checks lie; eyes-on is ground truth but expensive; tooling that closes the loop in seconds rewards a few hours of investment many times over.**

### 2026-05-15 PM — Milestone: end-to-end in-browser C → MacBinary → BasiliskII works on production

**What shipped.** A user clicks Build & Run on `wasm-hello/hello.c` in the playground, the browser compiles the C source through cc1.wasm + as.wasm + ld.wasm + Elf2Mac.wasm, splices a SIZE resource onto the result, hot-loads the `.bin` into the in-browser BasiliskII, and the app launches and renders "Hello, World!" on the desktop with `DrawString`. No CI, no server, no install, no auth. **First time anyone has done this in a tab.**

This closed the multi-day debugging marathon (cv-mac #82 → #97; wasm-retro-cc#22 → #26). The final blocker was the missing `--emit-relocs` ld flag (#97), found in 45 minutes by diffing our pipeline against the canonical Retro68 docker build (#96) — see Key Story #5 for the full retrospective on why that diagnostic should have come first.

**Path-choice meta-lesson worth capturing.** Epic #19 (the original "full in-browser IDE with C compilation" proposal) was closed in 2026-04 after a five-reviewer pass estimated 4-9 engineer-months to port GCC + ld into WebAssembly. The estimate was correct *about the path it assumed*: porting GCC's fork/exec model into Emscripten genuinely is months of work.

**A different path existed and nobody had named it:** don't port the tools, **wasm-compile the existing Retro68 binaries** as standalone Emscripten modules and orchestrate them from JavaScript. Each tool runs as a separate `Module.callMain([…])` invocation — no fork/exec emulation needed because each tool is a separate process from the OS's perspective; JavaScript becomes the equivalent of GCC's driver. That work was ~2 weeks (wasm-retro-cc Phase 2.0 → 2.3d, May 2026), not 4-9 months.

The thing that the original closure missed wasn't "we have more engineer-months now" — it was "we evaluated *one specific path* and called it infeasible, without surveying whether a different path existed." When you close an Epic as infeasible, **the closure rationale describes a particular path, not the universal answer.** A revival should be triggered when someone names a path the original post-mortem didn't consider, not when the budget grows.

If that's the only line you take from this entry: **closed-as-infeasible doesn't mean closed-as-impossible.** It means "the path we evaluated was wrong." Different paths are worth surveying explicitly, especially before locking in a 4-9 engineer-month closure rationale into the docs as conventional wisdom.

### 2026-05-15 PM — The type-3 was a missing `--emit-relocs` flag, diagnosed in 45 minutes via canonical-build diff

**Context.** Multi-day debugging of "structural-pass-but-runtime-fail" in the in-browser C pipeline (cv-mac #82–#92, wasm-retro-cc#22–#26) hit a wall: even after fixing PROVIDE(_start), the multi-seg ld script, SIZE resource splicing, libgcc inclusion, section-name selectors for `_start`, etc., **production still bombed with a type-3 address error at app launch**. Each prior fix was legitimate. None of them, individually or together, closed the loop.

The Musashi harness ([cv-mac #89](https://github.com/khawkins98/classic-vibe-mac/issues/89)) had run out of diagnostic depth — it could verify the trampoline reaches `Retro68Relocate`, but couldn't see what happened next without an unbounded investment in Toolbox stubs (Resource Manager, Memory Manager, low-memory globals, OS trap dispatch, LoadSeg, …). [cv-mac #95](https://github.com/khawkins98/classic-vibe-mac/pull/95) added a first batch of stubs but the harness's diagnostic horizon still ended at the first GetResource call.

**The diagnostic that actually worked.** Per [cv-mac #96](https://github.com/khawkins98/classic-vibe-mac/issues/96): pull the `ghcr.io/autc04/retro68:latest` Docker image, build the SAME `wasm-hello/hello.c` inside it with `m68k-apple-macos-gcc -v -save-temps -Wl,--verbose -o hello.code.bin hello.c`, and **side-by-side every flag against our pipeline.**

The result, in three layers:

1. **GCC `-v` output** showed the canonical collect2 invocation explicitly:
   ```
   collect2 -plugin liblto_plugin.so … -elf2mac -q -undefined=_consolewrite -o hello.code.bin \
     -L<sysroot>/lib hello.o --start-group -lgcc -lc -lretrocrt -lInterface --end-group
   ```
   The flag we were missing: `-q` (short for `--emit-relocs`).

2. **`objdump -h` on the ELF** confirmed the consequence. Canonical ELF: `.code00001`, `.code00002`, `.data` all had the `RELOC` flag. Ours: same sections, **no `RELOC` flag**. ld had applied the relocations in place and discarded them, because we hadn't asked it to keep them.

3. **The Musashi harness's resource listing** made the runtime impact visible. Canonical RELA 1 = 230 B (real relocation entries); ours = 2 B (empty terminator). At runtime libretrocrt's `Retro68Relocate` walks the RELA resource to fix up cross-segment pointers. With 230 B of real entries, fix-up works and `main()`'s first cross-segment call lands on real code. With 2 B of nothing, every cross-segment pointer still references its ELF virtual address (0x0000xxxx), so the first such call jumps to low memory → type-3 address error.

**The fix.** One line added to `compileToBin`'s ld argv:

```ts
"--emit-relocs",
```

After the fix, the rebuilt binary has byte-identical resource layout to the canonical: 12544 B total, 8 CODE segments, RELA 1 = 230 B, RELA 2 = 5 B, RELA 3–8 = 2 B each (empty for segments with no relocs). Musashi harness runs cleanly through `_start`, into `Retro68Relocate`, with PC staying within CODE 1 — no low-memory wandering.

**Meta-lesson (also captured at the top of this file as Key Story #5).** When you bypass the GCC driver (no CMake, no `m68k-apple-macos-gcc`, hand-rolled cc1 + as + ld + Elf2Mac orchestration from JavaScript), **the canonical build's `-v` output is your specification.** It's free. It's exact. It's *already correct*. There's no shortcut that beats it. Three days of bug-by-bug diagnosis would have collapsed to one afternoon if we'd run the diff first.

**The reason we didn't run the diff first** is that the diff-first move *felt* like overhead. Each individual bug we found was real, each fix was justified, and at any moment the next deploy felt like it would close the loop. The cost of building diagnostic infrastructure feels speculative when the next experiment feels close enough. **It almost never is.** When you've been wrong N times in a row about "the next deploy will fix it", treat that as load-bearing evidence that your mental model is incomplete and only an external source of ground truth (the canonical build, the original spec, the working reference) can close the gap.

### 2026-05-15 — `_start` ended up in `.code00002` because file-form ld selectors don't match standalone `.o` files

**Context.** After fixing the multi-seg-PROVIDE bug ([wasm-retro-cc#25](https://github.com/khawkins98/wasm-retro-cc/pull/25)), the binary still crashed at launch — CHK error in BasiliskII's bomb dialog. The Musashi harness once again earned its keep: dumped the linker map and showed `.text._start 0x00002554 0x4c /sysroot/lib/start.c.obj` placed under `.code00002`, not `.code00001`.

**Why that's fatal.** The entry trampoline (laid out at the top of `.code00001` by the ld script) does a relative `BSR+ADDI+RTS` to reach `_start`. The relative jump assumes target is in the same segment. When `_start` lives in `.code00002`, the trampoline computes an address as if it were in CODE 1, hits unmapped memory, dies.

**Root cause.** The script's `.code00001` filters for the entry code are archive-form:

```
*/libretrocrt.a:start.c.obj(.text)
*/libretrocrt.a:start.c.obj(.text.*)
```

These match `start.c.obj` *only when ld sees it as an archive member*. Our pipeline (and cv-mac's `compileToBin`) extracts a standalone `/sysroot/lib/start.c.obj` and passes it explicitly on the ld command line — so ld treats it as a standalone object, and archive-form filters don't match. `.text._start` falls through every selector until `.code00002`'s catch-all `*(.text.*)` claims it.

The link map shape gives this away: archive-loaded files appear as `libretrocrt.a(start.c.obj)`; standalone-loaded files appear as `/sysroot/lib/start.c.obj` — *no parentheses*. Same source object, different formatting; the script's selector syntax distinguishes them.

**What didn't work.** Tried adding file-path-form selectors (`*/start.c.obj(.text.*)`, `*start.c.obj(.text.*)`, `/sysroot/lib/start.c.obj(.text.*)`) inside the same SECTIONS block. None matched — the link map didn't even list them. GNU ld silently ignored file-path-form selectors that have no archive separator when mixed with archive-form selectors in the same script. Disorienting; the manual implies either form should work. In practice, **don't mix**.

**Fix that worked.** Switch to **section-name** selectors, which are file-agnostic:

```
*(.text._start)
*(.text._start.*)
```

Added above the archive catch-all in `.code00001`. Pulls `.text._start` whether `start.c.obj` reaches ld as an archive member or as a standalone object.

Shipped as [wasm-retro-cc#26](https://github.com/khawkins98/wasm-retro-cc/pull/26). cv-mac vendored bundle re-synced.

**Diagnostic gotcha caught along the way.** When you ask ld for a link map via `-Map=/tmp/link.map` while running ld through Emscripten's `Module.callMain`, the map gets written to the **Module's MEMFS**, not the host's `/tmp`. I lost a round of diagnosis reading a stale host-side `/tmp/link.map` from a previous run, thinking my filter changes had no effect. Always `Module.FS.readFile("/tmp/link.map")` and write it back to the host fs before reading.

**General rules added.**

1. **For runtime-required symbols that must land in a specific output section, prefer section-name selectors (`*(.text._start)`) over file-name selectors.** File-name selectors are fragile to how the object reaches ld.
2. **The link map's input-section listing is authoritative about which selectors matched.** If a selector you wrote doesn't appear there, ld silently rejected it. Don't trust the script syntax; trust the map.
3. **Don't mix archive-form and file-path-form selectors inside the same SECTIONS block.** Pick one. Section-name selectors avoid the question entirely.

**Pattern.** The Musashi harness diagnosed this in ~30 seconds (read the map, see the symbol address, compare against segment boundaries). Without it: another 30-minute deploy + eyes-on cycle, then guessing. This is the second time in a single afternoon the harness paid for itself. Reinforces the meta-lesson above.

### 2026-05-15 — Missing SIZE resource crashes libretrocrt startup with type-3
**Context:** After landing #86 (the ld-script + start.c.obj + libgcc fixes from wasm-retro-cc#22/#23), eyes-on test on deployed Pages showed a *new* failure mode: the app launches and immediately quits with a type-3 (illegal instruction) dialog. Same crash regardless of `main`'s body — including `int main(){ return 0; }` and `int main(){ while(1); return 0; }` produce identical type-3 dialogs with different binary SHAs (the compile sees source, the runtime can't survive startup).

**Finding:** Without a `SIZE` resource (`-1`) in the application's resource fork, the Mac OS Process Manager allocates the app a default tiny heap. libretrocrt's `Retro68Relocate` — the first non-trivial thing `_start` calls — fixes up runtime relocations and allocates working memory; on the tiny default heap it runs out of room and writes past the end, producing the type-3 trap before `main()` is ever invoked.

The Retro68 reference binary `hello-toolbox-retro68.bin` ships a `SIZE` resource generated by Rez from a project `.r` file via the CMake `add_application` macro. Its content:

```
SIZE -1: 10 bytes
  bytes: 00 80 00 10 00 00 00 10 00 00
  flags=0x0080 preferred=1048576 (1 MB) minimum=1048576 (1 MB)
```

Our in-browser pipeline doesn't run Rez for `rezFile === null` projects (today: only `wasm-hello`). The cv-mac splice path for `.r`-driven projects also doesn't currently generate a SIZE for projects whose `.r` doesn't define one.

**Action:** Added `makeRetro68DefaultSizeFork()` to `src/web/src/playground/build.ts` — a 320-byte hand-crafted resource fork containing exactly the reference's `SIZE -1` payload. `runBuildInBrowserC` now splices it onto the wasm-built binary via the existing `spliceResourceFork` helper. Regression test in `tests/e2e/playground-size-splice.spec.ts` parses the spliced output's resource fork and asserts the SIZE bytes match the reference verbatim.

**Why hand-crafted and not Rez-generated:** SIZE is fixed 10 bytes for any application using libretrocrt's defaults; running an entire wasm-rez compile to produce 10 bytes of static content would be ~30× the code path for zero benefit. The hand-craft also keeps the splice path purely synchronous + no extra wasm modules. If we later want per-project SIZE (different memory requirements), the same helper can read the bytes from a project field.

**General rule:** Mac classic apps with non-trivial C-runtime initialization need a SIZE resource. The Process Manager's default heap (~8 KB on early System versions, marginally larger on 7.5.5) is enough for assembly-only apps that don't allocate; it is NOT enough for any C app that uses libc or relocates globals.

### 2026-05-15 — Link `start.c.obj` first, before any archive (else `main` never runs)
**Context:** First eyes-on test of in-browser `Build & Run` on `wasm-hello`. App launched (zoom-rect animation, no crash dialog), then disappeared in milliseconds. SysBeep test produced no beep. Bare-loop test (`for (volatile long i = 0; i < 2e8; i++) ;`) exited just as fast — `main` was never running at all. Pasting invalid syntax did surface a compile error in the panel, so the compile path was definitely seeing user edits; the failure was downstream.

**Finding:** Extracted CODE 1 from the offending `.bin` and walked the entry trampoline's `ADDI.L #imm, (A7)` immediate to locate `_start`. The bytes there were `4e 75` — bare m68k `RTS`. That's the **`PROVIDE(_start = .)`** *fallback* from `retro68-flat.ld`:

```
PROVIDE(_start = .);
Retro68InitMultisegApp = .;
SHORT(0x4e75); /* rts */
```

Reference build's `hello-toolbox-retro68.bin` has libretrocrt's real `_start` (`LINK A6, #-8; MOVE.L #imm, D0; …`) at that offset.

Why ours doesn't pull the real one: **GNU ld's archive search is symbol-driven** — it pulls a `.o` from a `.a` only when an unresolved symbol references it. Our `in.o` defines `main` and references nothing in libretrocrt, so the archive scan never reaches `start.c.obj`. The script's `PROVIDE(_start = .)` then *defines* `_start` (as the fallback RTS) during script evaluation, `ENTRY(_start)` is satisfied, link succeeds — and the resulting binary's `_start` is a bare RTS. Launching the app jumps to that RTS and exits cleanly. `-u _start` *should* have forced the search but didn't — PROVIDE fires during script eval before archive search completes.

The Retro68 ld driver handles this implicitly by passing `start.c.obj` (or its equivalent crt setup) as an explicit input file *before* the script processes the PROVIDE. Bare ld doesn't.

**Action:** Three things together (all on wasm-retro-cc#22; the bundle vendoring + bridge update is this PR):

1. **Ship `libretrocrt.a:start.c.obj` as a standalone `.o`** in the bundle (extracted at bundle build time). The cv-mac bridge passes it to `ld` ahead of any `.a`, satisfying `_start` before the script's PROVIDE can fire.
2. **`--start-group … --end-group`** around the archives. Once start.c.obj is pulled it transitively references atexit / malloc / exit / etc., which cross-reference between libretrocrt / libc / libgcc. Single-pass scan misses these; the group forces iterative scanning.
3. **Add `libgcc.a` to the bundle.** libretrocrt's `syscalls.c` uses `__udivsi3` / `__mulsi3` (m68k has no native 32-bit divide; the compiler emits soft-fp helpers). The Retro68 ld driver auto-adds `-lgcc`; bare ld doesn't.

After: `while(1);` source produces a `.bin` with `below_a5=1400` (vs reference's 1428; was 76), real libretrocrt code at `_start`, and CODE 1 grows from 40 B to 7548 B. Within 2 % of the Retro68 reference's structural fingerprint.

**Rule of thumb:** when linking via `ld` directly (not through a compiler driver), be explicit about the things drivers do for you:

1. **Order matters.** Objects providing required symbols (like `_start`) must appear *before* any script-side `PROVIDE` of those symbols.
2. **`--start-group` for archive cross-references.** Single-pass scan silently drops them.
3. **`libgcc.a` is not optional** for m68k C — the compiler emits soft-fp/-divide helpers no other runtime provides.

This caps off the cv-mac #64 north star: write C in a browser tab, click Build & Run, watch a real 68k app boot inside BasiliskII. The compile-and-run loop now actually runs.

### 2026-05-15 — cc1.wasm (and the Retro68 toolchain in general) is not re-entrant
**Context:** First eyes-on test of the in-browser C compile-and-run path on deployed Pages. First click of Build & Run on `wasm-hello` worked end-to-end — Apps disk mounted, app launched cleanly, no crash dialog. Second click returned `error: cc1 exited rc=1 (hello.c:1)` with no parseable diagnostic surfaced.
**Finding:** GCC's `main()` mutates static globals — including `decode_options`' "output file already set" flag — and never resets them on exit. Emscripten can't simulate process re-creation; the heap and statics persist across `callMain` returns. The second `Module.callMain([..., "-o", "/tmp/out.s"])` on the same Module instance sees the prior call's `-o` state still set and errors with:

```
this.program: error: output filename specified twice
this.program: error: too many filenames given; type 'this.program --help' for usage
```

Same root cause as the Node-side bug I hit earlier in `wasm-retro-cc/scripts/verify-show-asm-bundle.mjs` (browser Emscripten can't reset module statics any better than Node Emscripten can).

**Worse:** the bridge's `compileToAsm` had the *exact same bug* — it cached the cc1 Module across edits, so every Show Assembly compile after the first was silently failing. The asm view kept showing the first successful result because the bridge doesn't clear it on subsequent failures, so the UX looked fine.

The wasm-retro-cc/spike `full-pipeline.mjs` test got away with it because each tool is loaded fresh per run of the script — same effect as fresh Module per call.

**Action:** Both `compileToAsm` and `compileToBin` in `src/web/src/playground/cc1.ts` now instantiate a **fresh** Module per invocation. The expensive parts have caches that survive:
  - cc1.mjs / as.mjs / ld.mjs / Elf2Mac.mjs ES factory modules — once-loaded via the browser's ES module loader.
  - cc1.wasm + sibling wasms — once-fetched, browser HTTP cache hits on re-instantiation.
  - Parsed sysroot blobs (`{ blob: Uint8Array, index: SysrootIndexEntry[] }`) — module-scope `headersBlobPromise` / `libsBlobPromise`.

What re-runs per call: Emscripten Module instantiation (~100–300 ms for cc1) and MEMFS sysroot mount (~100–200 ms for the 220-file headers walk). Net Show Assembly latency went from ~150 ms warm to ~400–500 ms warm — under the panel's 500 ms debounce, so the user-perceived "stop typing → asm updates" cycle is unchanged.

Regression guard: `tests/e2e/playground-compile-to-bin.spec.ts` now includes a "survives repeat calls" test that fails fast if the cache ever sneaks back in.

**Two general lessons:**
1. **Eyes-on caught what headless missed.** The cc1 silent-fail in Show Assembly had been there since #80 shipped — Playwright specs only ever exercised the first compile, so the bug never surfaced. The first real user click (yours) hit it on attempt #2. Reinforces the "ship-to-staging is the boot-test strategy" entry above: there's failure-mode space the headless harness doesn't cover.
2. **Assume single-shot for C-runtime wasm binaries until proven re-entrant.** GCC, binutils, and most C-compiled CLI tools were never written with "reset and run again in same process" in mind. The Emscripten wrapper makes the API LOOK re-entrant; the actual program almost certainly isn't.

### 2026-05-15 — In-browser C compile-and-run: ship-to-staging is the boot-test strategy
**Context:** cv-mac #64's north star — "write C in a browser tab, click Compile & Run, watch it boot on a 68k Mac." After cv-mac #80/#81/#82 + wasm-retro-cc #18/#19/#20, the JS-side compile path is real (`compileToBin` produces a structurally-valid MacBinary II APPL from `.c` source via cc1 → as → ld → Elf2Mac, all in the user's tab). What's not yet known: whether the 896-byte single-segment output actually boots on the embedded BasiliskII.
**Finding:** Headless Playwright probing of the boot path was inconclusive. The flow:
  1. Intercept the prebuilt-demo `.bin` fetch and substitute our wasm-built binary.
  2. Click the demo button — playground patches the bytes into the empty HFS template ("Apps" volume) and reboots the emulator.
  3. Wait for "Hello, World! loaded" status (mount confirmed).
  4. Screenshot the canvas — expecting to see an "Apps" disk icon appear.

  The mount fires correctly (status row flips), but the "Apps" disk never visibly renders in the headless screenshot regardless of how long we wait. The same flow with the *known-working* `hello-toolbox-retro68.bin` shows the same blank state in our probe — so the issue is headless capture, not the binary. Likely cause: Finder's desktop-redraw on disk-mount needs an event pump cycle that the headless tab isn't generating, or the canvas readback in Playwright captures stale frames after a worker reboot.
**Action:** **Stop probing headlessly.** Take the cheapest dispositive path: ship the in-browser C compile path to the deployed Pages playground (cv-mac #83 onwards) and click "Build & Run" with eyes on the screen. Failure modes the user sees are unambiguous (type-3 dialog, blank desktop, or visible "Hello, World!"). If real-user boot succeeds, the multi-segment ld script and SIZE resource (documented in wasm-retro-cc LEARNINGS "Phase 2.3d") become nice-to-have polish for larger programs rather than blockers. If it fails, the visible failure mode points at the specific fix.

Rule of thumb crystallised from this: when the verification environment doesn't faithfully simulate the production runtime, prefer staging-with-eyes over piling more layers onto the test harness. Visual evidence on real hardware is the ground truth a deeper headless probe is approximating anyway.

### 2026-05-15 — In-browser C toolchain bundle: split sysroot blobs for path-aware fetching
**Context:** Vendoring wasm-retro-cc#20's bundle into `src/web/public/wasm-cc1/`. The bundle holds four wasm tools (cc1, as, ld, Elf2Mac) + the Retro68 sysroot. Show Assembly only needs cc1 + headers; full Build .c needs all four tools + the lib archives + the ld script. The naive "one sysroot blob with everything" design would push the Show Assembly fetch cost up by ~1 MB brotli for libs it never reads.
**Finding:** Split the sysroot into two blobs at pack time — `sysroot.bin` (headers: gcc-include + include minus c++/) and `sysroot-libs.bin` (libretrocrt + libInterface + libc + libm + retro68-flat.ld). Each blob has its own JSON index. The cv-mac bridge fetches only what the current operation needs:
  - `compileToAsm` (Show Assembly) → `sysroot.bin` only.
  - `compileToBin` (Build .c) → `sysroot.bin` + `sysroot-libs.bin`.

  Both paths run independently; their respective lazy-load promises don't fight. Browser HTTP cache hits the same URL for shared assets (notably `cc1.wasm`), so a user who opens Show Assembly first and then clicks Build .c re-uses the cached compiler.
**Action:** Documented in the bundle's README under "Why two sysroot blobs". The bridge's `loadHeadersBlob` / `loadLibsBlob` cache promises live in `cc1.ts` module scope so multiple `compileToBin` calls within a session re-use the parsed blob without re-fetching or re-parsing.

### 2026-05-16 — "CI green" lied for two weeks because the wasm-shelf wasn't in CI
**Context:** A cross-repo audit (cv-mac #195, kicked off because a doc claimed nine wasm-* samples while the directory had 21) led to compiling every sample headlessly via the in-browser toolchain. Three of the 21 were silently broken: wasm-calculator (`/* pending operator: 0/+/-/*/ */` — the first `*/` closed the comment early, leaving a stray `*/` token), wasm-scrollwin (`#include <Controls.h>` against an in-browser sysroot that consolidates everything into `Multiverse.h`), wasm-dialog (legacy `SelIText`/`GetIText` against an `libInterface.a` that ships only the modern Universal Headers names). Every single one had been broken for some time and CI was green throughout.

**Finding:** Our `Cross-compile classic Mac apps (68k)` job builds the CMake apps using Retro68 in Docker — a different toolchain than what the playground uses. The wasm-shelf samples are compiled by the *browser's* wasm-cc1, which CI never touches. The browser-only path had no automation. The signal of "this sample is broken" was "a user clicked Build and the toolbar said failed" — which requires the user to click that specific sample, which most don't.

**Action (#213):** `scripts/audit-wasm-samples.mjs` walks every `src/app/wasm-*/` directory and runs the vendored toolchain end-to-end (cc1 → as → ld → Elf2Mac) on it, ~5 s for all 21 samples. Plumbed as a new CI job. Catches sample-or-toolchain regressions at PR-review time. Also exposed as `npm run audit:wasm-shelf` so you can run it locally before pushing.

**Pattern to remember:** "Tests pass" is only meaningful with respect to a code path the tests cover. When the production path and the test path diverge (native cross-compile vs in-browser cc1, here), assume nothing about the untested side. A 3-second `audit-by-compiling-all` script is cheaper than 15 minutes of "user clicks Build and reports".

### 2026-05-16 — Cross-tab source handoff via URL fragment: three subtle races to know about
**Context:** Adding a "Run in classic-vibe-mac" button to the wasm-retro-cc demo (#32 + cv-mac #194) — click on the demo, your C source opens in the cv-mac playground ready to Build & Run. The handoff is a base64-encoded URL fragment (`#cvm-import-source=<base64url>`). All client-side, no server.

**The three races that bit us:**

1. **Editor autosave overwrites the import.** First implementation: read the fragment AFTER `mountPlayground` resolves, write it to IDB, switch the project. Result: the editor had already loaded its initial content from IDB *before* my write, and the autosave (1 s debounce) wrote that initial content back, stomping the import. Fix: do the IDB write BEFORE `mountPlayground` is called so the editor's first read picks up the imported source.

2. **`initPersistence`'s smart-migration silently refreshes "unknown-version" content.** Fresh tab's IDB has no `bundleVersion` key. On boot, `initPersistence` interprets unset-version as "first run, migrate everything," walks each project, and silently replaces any file with no recorded `seedHash` with the bundled default. Our just-written import had no seedHash → got stomped. Fix: write `bundleVersion = BUNDLE_VERSION` to IDB at the same time as the import, marking storage as "current, no migration needed."

3. **Fragment, not query string.** GitHub Pages preserves fragments verbatim but does weird things with query strings under subpath deployments. Also: fragments never reach the server, which matters since the source might be private code the user hasn't published yet.

**Pattern to remember:** Browser persistence layers have implicit "migrate on first run" semantics that race against direct writes. When piggybacking on someone else's IDB, write the version sentinel they use to mark "no migration needed" alongside your write.

### 2026-05-16 — Smoke tests that fail because dead content was removed
**Context:** #225 ripped out the legacy below-the-fold "Read Me" + "Emulator Config" sections — pure deletion of content that no longer composed with the WinBox palette system. CI broke on a Playwright smoke test (`tests/e2e/placeholder.spec.ts`) that asserted `page.locator("h1").toHaveText("classic-vibe-mac")`. The `<h1>` lived inside the Read Me section we just deleted.

**Finding:** The smoke test was technically doing its job — it caught a missing DOM element — but the element wasn't load-bearing for the page's actual purpose. The h1 was *Read Me chrome*, and the Read Me itself was vestigial. A smoke test asserting on chrome that's about to be deliberately removed is testing the wrong invariant: it locks in chrome that should be free to evolve, rather than identity that should be stable.

**Action:** Replaced the h1 assertion with two checks that survive layout changes: the `.menubar` element is attached, and the `#cvm-menubar-version` chip contains "cv-mac". Both are page-identity signals (page renders, page knows what it is) without nailing down a specific chrome surface.

**Pattern to remember:** When a deletion PR breaks a smoke test, the question to ask first is "is this test asserting on chrome or on identity?" If chrome, the test was over-coupled and the deletion is exposing real test debt; update the test rather than restore the chrome. If identity (does the page boot? does the canvas mount? does the menubar render?), restore or rework. The smoke test should outlive several layout passes — if it doesn't, it's the test that needs to broaden.

**Side-effect cleanup:** Removing a chrome surface also tends to leave dead CSS that styled only that surface. After #225 the `.window__body h1/h2/h3` typography rules became dead — Read Me was their only consumer; the surviving `.window` users (playground, drawing-watcher preview) emit only `<p>`/`<pre>`. A separate small follow-up dropped them. Worth grepping for "what styled the thing we just deleted" as part of any chrome-removal PR — CSS rules don't get reported by `tsc` or the build, so they rot silently.

### 2026-05-16 — The "explain the never-pressed button" pattern (chrome captions for destructive actions)
**Context:** #218 item 3 retired a `.cvm-pg-toolbar-note` paragraph that sat permanently under the Playground toolbar explaining what Reset does: *"Reset throws away your edits and reloads this project from the original bundled source…"* The ticket noted the explanation belonged in the action's confirmation modal, not in permanent page chrome — and the existing code already had a `window.confirm()` covering it.

**Finding:** The caption was permanent vertical chrome explaining a button most users never press, on a panel returning users see every session. The information was correct and the prose was good, but the *placement* taxed every visitor on every load to mitigate a risk only a small fraction of visitors will ever face. The destructive-action confirm dialog, which fires at the moment-of-need, is the right home for that information — the user sees it only when they're about to do the destructive thing.

**Pattern to remember:** Permanent caption text below a button is a smell. Ask: does the user need this info *every time they see this button*, or *only when they're about to use it*? If the latter, move the prose into the confirm dialog (or a tooltip on hover for non-destructive actions). Permanent chrome is for actions the user uses frequently and benefits from constant reminders about; it's not for risk mitigation on rarely-used buttons.

**Bonus:** The Reset path already had `window.confirm()` covering the destructive risk. The chrome caption was load-bearing for *nobody* once the confirm was in place — pure duplication that nobody noticed because nobody re-audits successful onboarding copy. Removing it shrank the panel ~50 px without losing any user-facing function.

### 2026-05-16 — HFS volume name lives in *three* places that must agree
**Context:** cv-mac #220 — every Build & Run produced a generically-labeled "Apps" floppy on the Mac desktop, no matter which project. Goal: rename the in-memory disk to the project name ("Wasm Sound", "Wasm Hello") so the visual ties the disk to its source.

**The detour I went down first:** The obvious patch is MDB drVN (the volume-name field at MDB+36, a Pascal string in a 28-byte slot). Patched just that, mounted via `hmount`: *"Volume name is 'Wasm Hello'"* — looks great. Then `hls -al :` returned *"Expected volume 'Apps' not found"*. The catalog still has "Apps" baked into the root directory's own record.

**Finding:** HFS keeps the volume name in three places that all must agree:
  1. **MDB drVN** — what the Finder shows on the desktop. The "official" answer.
  2. **Catalog leaf node 1, rec0** — the root directory's own catalog entry. Keyed by `parentID=1 + name="Apps"`. `hfsutils`'s `hls` and Disk First Aid look this up *by name* and fail with "Expected volume X not found" if it doesn't match drVN.
  3. **Catalog leaf node 1, rec1 (thread record)** — the root-dir thread record's `thdCName` field, a Pascal string padded to 32 bytes inside the cdrThdRec. Disk First Aid cross-checks this against drVN.

(2) is the hard one — renaming changes the key's `keyLength`, which shifts every subsequent record in the leaf node and requires updating the offset trailer too. (1) is a one-byte length + bytes write. (3) is in-place within the existing 32-byte name field.

**Pattern to remember:** When a value is denormalized across multiple data structures, find them *all* before patching. Cheap-path patching the "obvious" copy and assuming the others are derived (or that the consumer reads the obvious one) is how you produce data that *looks* right under casual inspection (`hmount` worked!) but breaks anything more thorough (`hls`, Disk First Aid). The follow-up `hls` failure was the easy one — silent half-corruption that only Disk First Aid catches is the dangerous failure mode.

**Bonus bug surfaced by the rename:** `bumpRootDirValence` had hardcoded `dataOff = rec0 + 12` — only correct when keyLength=11 (i.e. name="Apps", the template default). After a rename to "Wasm Hello" (keyLength=17), the data area moves to `rec0 + 18`, and the hardcoded 12 was scribbling `dirVal+1` into the key area. Fixed by computing `dataOff = rec0 + 1 + keyLength` dynamically. Generalises: **hardcoded offsets in serialization code are landmines waiting for the next adjacent change** — compute offsets from the structure, not from a known-good example.

### 2026-05-16 — Dead-CSS-as-deletion-fallout: a pattern that keeps recurring
**Context:** Repeated three times in one PR-batch sprint: a UI surface gets deleted, and CSS that only styled that surface stays behind as dead code. The build doesn't flag it (CSS rules aren't reachable in any TS analysis), so it accumulates until someone deliberately grep-audits.

**Cases this sprint:**
  - `.window__body h1/h2/h3` rules — dead after #225 ripped out the below-the-fold Read Me section. Found in #230.
  - `.cvm-pg-opt*` rules (toolbar optimization picker) — dead since #123 moved the picker into the Preferences palette. Found in #231 (months after the move; I'd even unknowingly *modified* the dead rules in #218's `row` layout pass).
  - `.cvm-ide .cvm-pg-tabbar { display: none }` — dead because `.cvm-ide` is never applied to any element in TS. Survived multiple chrome refactors because nothing surfaced "this rule never matches" as a signal.

**Pattern to remember:** **When a deletion PR removes a chrome surface, grep CSS for rules whose only consumer was that surface as a follow-up step.** CSS has no compile-time reachability check — dead rules rot silently, sometimes get accidentally modified by later PRs that don't notice nothing renders. The grep is cheap (`grep -n "<removed-class>" src/web/src/style.css`), runs in seconds, and prevents the "I refactored the dead rule and shipped no visible change" failure mode.

**Tooling generalisation:** A lint that warns on CSS classes referenced only inside style.css (no TS / HTML emission) would catch this automatically. Not adding it speculatively — but if the dead-CSS finds recur in the next sprint, it earns its keep. For now: the audit checklist line is *"removed a chrome surface → grep its classes."*

**Side-effect:** The audit pattern also surfaces the inverse — TS that *does* emit a class but the CSS doesn't exist (missing styles). Less common but worth a glance when you're already grep-spelunking.

### 2026-05-16 — HFS catalog walking: gotchas + offsets, captured for the next time
**Context:** cv-mac #245 (suppress boot-time Finder window auto-opening) required walking the boot disk's HFS catalog B-tree to find every directory record and zero its `DXInfo.frOpenChain` field. We already manipulate the in-memory secondary disk's catalog in `hfs-patcher.ts`, but that's a tiny baked template with a known single-leaf-node layout. The boot disk is 384 catalog nodes spread across multiple leaves; needed a real walker.

**Findings worth carrying forward — they're not in `hfs-patcher.ts`'s comments because we sidestepped them on the small disk:**

  - **`drCTExtRec[0].startBlock` is at MDB offset 150**, not 146. (`146` is `drCTFlSize`, the catalog file size in bytes; the 22-as-u16 there is the EXTENTS overflow file's count, which happens to match the small template's catalog start by coincidence — a great way to be wrong without noticing.)
  - **BTHeader record offsets are `+14/16/20/24/28/32` from node start** (bthDepth/bthRoot/bthNRecs/bthFNode/bthLNode/bthNodeSize). Got these off-by-4 first try because I'd cached "fields are 2 bytes each from +14" — they're not; `bthRoot` is u32 not u16, so the offsets walk in 2/4/4/4/4/2 increments.
  - **The leaf chain is followed via `fLink` from `bthFNode`**, with the last leaf's fLink = 0. Don't trust `bthLNode` as a termination signal — it's reported, but my probe found 97 leaves following fLink when bthLNode claimed node 25 (i.e., the count was wrong somewhere). The visited-set defensive loop check is load-bearing.
  - **The catalog disk offset is `drAlBlSt × 512 + extentStartBlock × drAlBlkSiz`.** `drAlBlSt` is in 512-byte logical blocks (not alloc-block units), so you can't just multiply both sides by drAlBlkSiz.

**Pattern to remember:** When working with a binary format that has multiple structures of similar-looking sizes (HFS MDB has *two* extent records: one for the extents overflow file at +134, one for the catalog file at +150 — both 12 bytes of `{startBlock(u16) + count(u16)}` × 3), don't reach for the offset from memory. Probe a known-good file for a value you can verify (the small `empty-secondary.dsk` has catalogFirstAllocBlock = 22; scan the MDB for u16s == 22; cross-check against the layout doc; **then** write the constant down).

### 2026-05-16 — Custom volume icons via Icon\r + HasCustomIcon flag
**Context:** cv-mac #244 — the hot-loaded secondary disk was showing as a generic removable-cartridge icon on the Mac desktop. User wanted it to look like a 3.5" floppy. BasiliskII assigns the icon based on the driver mounting the disk — changing the driver is deep work. Custom icons are the cheap alternative: a per-file/per-folder override the Finder honours.

**The three-part trick:**

  1. **Invisible file at the volume root literally named `Icon\r`** — that's "Icon" + 0x0d CR byte. The Finder hard-codes this filename when looking for custom icons. The CR byte is the same convention the upstream community image used for the Aladdin folder's icon files (which we hit in #243's recursive pruning); it's not project-specific weirdness.
  2. **`ICN#` resource at the conventional ID `-16455`** inside the icon file's resource fork. 32×32 1-bit icon (128 bytes) + 32×32 1-bit mask (128 bytes) = 256 bytes total resource body. Optionally `icl4`/`icl8` at the same ID for color (we ship 1-bit only — Mac OS falls back to it on color displays).
  3. **HasCustomIcon bit (frFlags bit 10, mask 0x0400)** flipped on the volume root's DInfo. Without this bit, the Finder ignores the icon file entirely.

**Resource-fork encoding (HFS) is straightforward but fiddly:** 16-byte header (data + map offsets and sizes) → 240 bytes of system/app reserved → resource data section (u32 length + resource bytes per resource) → resource map (header copy + type list + ref list + name list). For one `ICN#` at one ID with no name: 666 bytes total file. See `floppy-icon.ts:buildIconResourceFork` for the encoder.

**Cross-link:** Same surface as #245 — both touch `DInfo`/`DXInfo` fields in directory catalog records. The `frFlags` bits we flip for HasCustomIcon are at data offset 30 within cdrDirRec; `frOpenChain` (the field #245 zeroes for window suppression) is at data offset 42. Two fields, same record, same dynamic-keyLength gotcha (always compute `dataOff = rec0 + 1 + keyLength` rather than hard-coding `rec0 + 12` — that bug surfaced in `bumpRootDirValence` during #241's rename work and bit us again here).

**Pattern to remember:** When the obvious cheap path involves emulator-level changes (here: registering the disk as a floppy media type to get the floppy icon), check if the *data* can be patched instead. A 666-byte resource fork + one flag bit is way cheaper than an emulator patch — and works without any driver-layer knowledge.

### 2026-05-16 — `frOpenChain` truncation: 3 of 4 boot windows in one bit-flip
**Context:** cv-mac #245 wanted to suppress four boot-time Finder windows (Mini vMac Boot v2 root, Applications, Disk Copy 6.1.2, Shared). The Finder's "auto-open these" list is a linked chain of folder CNIDs threaded through every folder's `DXInfo.frOpenChain` field, starting at the volume root.

**Action:** Zeroed `frOpenChain` on every directory record in the boot disk's catalog (via `scripts/suppress-boot-windows.mjs`, wired into `build-boot-disk.sh`). Truncated the chain at the root → none of the chained folders auto-open.

**Result:** 3 of 4 windows closed (verified by post-boot Playwright screenshot). The fourth (Shared) is an extfs-mounted volume with no catalog entry — its window state lives only in the boot disk's Desktop DB. That's a separate ticket (#245 stays open with narrowed scope).

**Pattern to remember:** When a binary format has both a "structured live data" surface (catalog) and a "denormalized derived cache" surface (Desktop DB), patch the structured one first — it's documented, the change is local, and the cache typically rebuilds correctly from it. Reverse-engineering the cache format only earns its keep if the structured-data patch *doesn't* work, which is an empirical question worth answering cheaply first. Two hours of catalog patching closed 3/4 of #245 without ever touching Desktop DB; the remaining 1/4 might force Desktop DB work, or might fall to a different mechanism entirely (extfs-side rather than disk-side).

### 2026-05-16 — Strings crossing the browser → Mac Toolbox boundary need MacRoman-safe bytes
**Context:** The wasm-icon-gallery demo header read *"Icons loaded from icons.rsrc (☐ö☐\`è☐\`è☐\`ö…)"* in the actual Mac OS window — where I'd intended *"(★★★★★★)"*. The user spotted it in the post-Build-&-Run screenshot.

**Cause:** I wrote ★ characters as literal UTF-8 (3 bytes each: `E2 98 85`) inside C/Rez source. When the build pipeline turns that into a Pascal-string literal and the Mac's Text Manager renders it via `DrawString`, the Toolbox interprets the bytes as **MacRoman**, not UTF-8. MacRoman doesn't include U+2605 — so each star's 3 UTF-8 bytes get rendered as 3 unrelated MacRoman glyphs.

The same code lived in two DITL StaticText blocks (about-box blurbs in arkanoid + icon-gallery) — same garbled rendering when the user opens About.

**Action:** Swapped to ASCII-safe labels ("6-star tier" / "5-star tier"). The browser-side rendering (project-dropdown stars via `complexityStars()`) is unaffected — that runs in the browser where UTF-8 ★ works correctly.

**Pattern to remember:** **Any string that crosses the browser-to-Mac-Toolbox boundary needs to be MacRoman-safe.** Browser UI can use full Unicode (the project dropdown uses ★/☆ all over the place). But Pascal-string literals inside `.c`/`.r` source ship raw bytes to `DrawString` and have to stay in MacRoman's printable subset:

  - 7-bit ASCII (0x20-0x7E) is always safe — same in both encodings
  - Anything above 0x7F has different glyph mappings between MacRoman and Latin-1/UTF-8 (e.g. UTF-8 ™ = `E2 84 A2`, MacRoman ™ = single byte `0xAA`)

If you need non-ASCII characters in a Mac-side string, encode them as MacRoman bytes directly (`\xAA` for ™, `\xC4` for ƒ, etc.) and don't rely on the file's source encoding. The compiler doesn't transcode.

**Cross-link:** Aladdin's `Icon\r` file (#243) and Disinfectant INIT's SOH-prefixed name (#240) are the same family — sometimes you *want* to author non-ASCII bytes deliberately; using bash ANSI-C quoting (`$'\x01...'`) or `\x` C escapes is the explicit, correct way. Implicit UTF-8 source encoding is the trap.

### 2026-05-16 — When to abstract, and when not to (the Toolchain interface)
**Context:** cv-mac #100 Phase C asked for a Toolchain backend abstraction so future PowerPC support (per #98) could slot in. The issue's sketch proposed a deep interface — separate `compileSources()` / `linkObjects()` / `packageExecutable()` phases plus capability flags.

**Finding:** The deep separation was overkill for the actual use case. Every existing caller works against `compileToBin`'s shape — sources in, MacBinary out, plus diagnostics + per-stage timings. A backend that wants to swap out *only* the linker but keep the same compiler isn't a use case we have or are likely to get — every alternative target (PowerPC, ORCA/C, TI-99, whatever) is a distinct toolchain end-to-end, not a mix-and-match of stages.

**Action:** Shipped a thin `Toolchain` interface with one `compile()` method that wraps the existing `compileToBin`, plus a tiny registry. Capabilities expose what the IDE actually queries (multifile, mixedResources, cxx, optLevels). The single registered backend is `retro68-68k`; PowerPC adds a second entry, no plumbing change required.

**Pattern to remember:** YAGNI applies even to ostensibly-future-proofing abstractions. The right level of abstraction is the level your *current* consumers actually use; abstracting further bakes in assumptions about the second backend that may not match what it actually needs. The deeper compile/link/package split can be added if and when a backend wants it; the thin interface doesn't preclude it.

### 2026-05-16 — Vendored MacRoman source files: BSD grep silently treats them as binary
**Context:** Debugging why Glypha III (#255) launches and silently exits. I grepped for `HandleEvent`, `quitting=`, `DoMenuChoice` etc. across the 9 upstream `.c` files and got zero matches outside `Main.c`. Spent ~15 minutes convinced the upstream was missing a tenth source file with all the event-handler globals — even cross-checked the GitHub API listing of `softdorothy/Glypha3/Source/` against what I'd vendored. The two lists matched.

**Cause:** BSD grep on macOS auto-detects files with high bytes (>0x7F) and silently classifies them as binary, suppressing matches unless you pass `-a`. John Calhoun's Glypha source is **MacRoman-encoded** — typographic dashes, smart quotes, and ellipses in the comments are all single high-byte characters. `file *.c` correctly reports them as "ISO-8859 text"; cc1 reads them as MacRoman and compiles fine; grep silently lies.

**Action:** Re-grepped with `LC_ALL=C grep -a` and the missing functions appeared exactly where the header comments said they would (`ToolBoxInit` in SetUpTakeDown.c:76, `HandleEvent` in Interface.c, etc.).

**Pattern to remember:** Vendored period Mac source is almost always MacRoman-encoded — the `file` command will report "ISO-8859 text" or "non-ISO extended-ASCII text" rather than plain "ASCII text". For any vendored upstream:
  - Default to `LC_ALL=C grep -aE …` when searching.
  - Pre-flight: `file *.c` — anything non-ASCII needs `-a`.
  - The same trap exists for `xargs grep` pipelines that filter "Binary file X matches" output silently — they'll drop real matches without complaint.

`cc1.wasm` itself handles MacRoman input correctly (the bytes survive into the string-table verbatim, which is exactly what `DrawString` wants — see the 2026-05-16 entry on the MacRoman browser → Toolbox boundary). The encoding *only* trips up host-side text tools that didn't expect non-UTF-8.

### 2026-05-16 — Vendoring CodeWarrior-era Mac source through Universal Headers: one Externs.h shim block
**Context:** Onboarded John Calhoun's Glypha III (#255) — 6600 LOC across 9 `.c` files, originally targeting CodeWarrior 1992-era toolchain. CodeWarrior shipped an implicit "MacHeaders" precompiled prefix that contained every Toolbox umbrella header and every legacy Toolbox name. Retro68's Universal Headers consolidated some of that into different umbrellas (`Multiverse.h`) and renamed many API entry points across the System 6 → 7 → 7.5 evolution.

**Finding:** All the compatibility gaps fit in **one consolidated shim block at the top of `Externs.h`**, organised into three categories:

  1. **Explicit Toolbox `#include`s** — replaces the missing PCH. ~17 headers covering QuickDraw / Windows / Menus / TextEdit / Dialogs / Events / Sound / Resources / ToolUtils / Files / Devices / Memory / OSUtils / Errors / Gestalt / Palettes / QDOffscreen. Without these, the first `Boolean` or `Rect` typedef in the upstream source triggers an "unknown type" error.

  2. **Legacy-name `#define` aliases** — Toolbox renamed many functions between System 6 and Universal Headers; the old names are gone entirely from modern headers. One-line `#define` aliases keep the upstream source byte-identical:
     ```c
     #define SetItem       SetMenuItemText
     #define SelIText      SelectDialogItemText
     #define DisposDialog  DisposeDialog
     #define SetSoundVol(v) ((void)0)    // legacy, no UH equivalent
     ```

  3. **Universal Headers constants spelled or numbered differently** — `initMono`, `initNoInterp` (lowercase b in `SndCallbackUPP` vs CodeWarrior's capital B), `uppSndCallbackProcInfo = 0x000003C0` (no longer publicly exposed), `ToolTrap = 0xA800`, `geneva = 3`. The numeric values come from *Inside Macintosh* references — modern headers either renamed or hid them.

**Subtle rule:** If your shim's typedef collides with a sysroot definition (a header you didn't realise was including the type indirectly), **drop the typedef but keep the missing `#define`s**. Don't try to `#ifndef`-guard around the typedef — easier and safer to rely on the sysroot. I hit this with `RoutineDescriptor` (already in `MixedMode.h`) — removing my typedef and keeping just the `BUILD_ROUTINE_DESCRIPTOR` macro override fixed the link cleanly.

**Folder-Manager / Standard-File-heavy files** (Glypha's `Prefs.c` was 523 lines of Gestalt + FindFolder + FSpCreate) aren't worth shimming. Replace them wholesale with no-persistence stubs and preserve the original as `Filename.upstream` for archeology (see `src/app/wasm-glypha3/Prefs.c.upstream`). The playground-demo use case never needs real preferences.

**Pattern to remember:** The one-shim-block-in-`Externs.h` approach beats per-file patching because (a) future upstream updates rebase cleanly — your changes are scoped to one file, (b) the audit reviewer reads one diff hunk and understands the entire compatibility story, (c) trivial renames like `SndCallBackUPP` → `SndCallbackUPP` can be done in-place with `perl -i` because the upstream source is otherwise untouched. This generalises: when porting a large vendored codebase across a header generation gap, prefer a thin compatibility layer at the boundary over scattered per-file edits.

### 2026-05-16 — When a shim matches a sysroot symbol's NAME but not its SEMANTICS — the `ToolTrap = 0xA800` trap
**Context:** Glypha onboarding (#255) defined `ToolTrap` as `0xA800` in `Externs.h`. That value IS a Trap Manager constant — the mask for the Toolbox-trap-number range (Toolbox traps live at 0xA800-0xAFFF). The symbol `ToolTrap` carrying that 0xA800 meaning shows up in some classic MacHeaders period docs. So the shim's spelling and value both have provenance — but it was still wrong.

**Cause:** Universal Headers spell *the same identifier* `ToolTrap` as a member of the `TrapType` enum (= 1, paired with `OSTrap` = 0). It's the **selector** value passed as the second arg of `NGetTrapAddress(trapNum, tType)` — and `TrapType` is `signed char` (SInt8). When Glypha's `Utilities.c:TrapExists` does `NGetTrapAddress(theTrap, ToolTrap)`, our 0xA800 (= 43008) gets silently truncated to 0 — which is `OSTrap`. Every TrapExists() call on a Toolbox trap therefore queried the wrong dispatch table and returned the wrong answer. Broke `CheckEnvirons`'s Gestalt-availability probe and contributed to silent-exit behaviour before `LoadGraphic` NULL even got a turn.

**How it surfaced:** gcc emitted `Externs.h:72:18: warning: overflow in conversion from 'int' to 'TrapType' {aka 'signed char'} changes value from '43008' to '0'`. **The warning is the diagnostic** — it pointed straight at the line. Without it the symptom (silent exit) would have been very hard to attribute.

**Action:** Aliased to the sysroot enum members:
```c
#ifndef ToolTrap
#define ToolTrap kToolboxTrapType
#endif
#ifndef OSTrap
#define OSTrap kOSTrapType
#endif
```

Glypha's source compiles unchanged and behaves correctly. Sysroot still uses its own `kToolboxTrapType`/`kOSTrapType` spellings; the shim translates.

**Pattern to remember:** When shimming a CodeWarrior-era symbol for Universal Headers, **check what type the sysroot expects when the symbol is used as an argument** — name-and-value matches aren't enough if the *semantic kind* differs (mask vs selector vs flag vs enum member). The 2026-05-16 LEARNINGS entry on the consolidated-shim block was right about *where* to put compatibility code; this entry refines *what* it should contain: shims for things that flow into typed arguments must respect the destination type, not just the source value's existence.

**Diagnostic heuristic:** if cc1 emits any `[-Woverflow]` warning at a `#define` line in your compatibility shim, treat it as a bug, not a noise warning. The compiler is telling you the value you stored won't fit the slot it'll be loaded into.

### 2026-05-16 — Debug-channel back-from-the-Mac: file in extfs beats trap interception
**Context:** Implementing the Output panel's Console tab (#104 placeholder) — needed a way for a running 68k Mac app inside BasiliskII to surface log lines to the JS-side IDE chrome in near-real-time.

**Options weighed:**
1. **Trap interception in BasiliskII.** Patch `_DebugStr` ($A9FF) and `_DrawString` ($A884) inside the WASM emulator to fork copies into a JS-accessible buffer. Most "Mac-native" — would capture *any* code's `DebugStr` calls, including vendored sources. Cost: requires modifying BasiliskII C++ and rebuilding the WASM cores, tracking upstream forever, plus design work for the shared-memory buffer and back-pressure.
2. **Trap-replacement INIT on the boot disk.** Install a system extension that overrides `_DebugStr` to write to a known low-memory slot the host can poll. Pure Mac OS pattern, but inserting it requires editing the vendored boot disk image. Heavy infrastructure for a debug aid.
3. **File-based back-channel through the existing extfs.** Mac calls `cvm_log()` → writes to `/Shared/__cvm_console.log` via HOpen/SetFPos/FSWrite. JS-side watcher polls the file every 1s via the existing emulator-worker postMessage channel, ships only the new tail (`fromOffset` → `bytes` + `totalSize`). The same back-channel pattern PixelPad uses for live drawing previews (#125).

**Action:** Shipped option 3 in one PR (#261, ~545 LOC including a 6-click demo, the C library, the watcher, and worker plumbing). End-to-end working in under a day; trade-off is it only sees opt-in `cvm_log()` calls, not arbitrary `DebugStr` invocations in code we didn't write.

**Pattern to remember:** When you need a runtime back-channel from the emulator to the host UI, prefer **reusing the existing extfs / shared-folder plumbing** over patching the emulator. The cost asymmetry is enormous: emulator patches are a maintenance commitment with every upstream rev; a Mac-side library + file-poller is a one-shot drop-in. The trade-off (Mac code must opt in) is usually acceptable for debug/dev tooling, where the relevant code *is* yours to instrument. Save the emulator-patch budget for things that genuinely can't be done any other way (e.g. timing-sensitive cycle counting, breakpoints).

**Incremental-poll contract worth keeping:** `poll_X { fromOffset }` → `data { bytes: Tail, totalSize }` lets the watcher carry a running offset, ship only what's new, AND detect truncation (when `totalSize < lastOffset` the source called something like `cvm_log_reset()` — wipe the UI). This is materially nicer than the all-or-nothing `poll_X` → `data { full }` shape PixelPad uses, and a good template for the next file-based watcher.

### 2026-05-17 — Diagnostic-via-instrumentation: patch the vendored error handler, don't try to read the user's mind
**Context:** Glypha III (#255) silent-exited on launch (#256, closed 2026-05-18) — at least three independent failure modes stacked on top of each other (the ToolTrap shim semantic bug, the missing PICT resources, eventually the missing 'snd ' resources). The user-visible symptom was identical for all of them: app vanishes within a second, no dialog, no message anywhere. Debugging blind is awful. The final root cause turned out to be a wasm-rez C-stack overflow on large resource forks (#287); the recipe for getting from "vendored app crashes silently" to "vendored app runs" is now distilled in [`docs/DEBUGGING-VENDORED-APPS.md`](docs/DEBUGGING-VENDORED-APPS.md) (when it breaks) and its happy-path counterpart [`docs/VENDORING-A-MAC-APP.md`](docs/VENDORING-A-MAC-APP.md).

**Action:** Instead of trying to teach the host (cv-mac) to recognise *what* failed inside the Mac app, **patch the vendored app's own fatal-error handler to surface its message through the Debug Console** before it tears the app down. For Glypha that meant two lines at the top of `Utilities.c:RedAlert` (#265):

```c
cvm_log("RedAlert (fatal):");
cvm_log_p(theStr);
ParamText(theStr, "\p", "\p", "\p");   /* unchanged below */
Alert(kRedAlertID, 0L);
ExitToShell();
```

Now every fatal exit emits the exact message string (e.g. "A Graphic Couldn't Be Loaded") into the Output → Console pane within ~1s. The user sees *why* the app died without needing to attach a debugger, read the source, or even understand what `RedAlert` is.

**Why this beats the alternatives:**

  - **Trap interception** (`_DebugStr` / `_ExitToShell` in the emulator): emulator-patch maintenance cost forever. Not justified for a debug aid.
  - **Stack trace on crash**: 68k doesn't have unwinding metadata. You'd need MacsBug or a custom trap-driven tracer. Heavy infrastructure for an opt-in case.
  - **Logging at every `RedAlert` call site**: 9+ touchpoints in Glypha alone, none of them stable across re-onboarding. Patching the handler is 1 touchpoint at the choke point.

**Pattern to remember:** Any vendored app you onboard will have its own error funnel — `RedAlert`, `Fatal`, `AbortApp`, `Die`, whatever the original author named it. The first thing to do after the app compiles but before debugging *runtime* problems is **find that funnel and wire it into `cvm_log`** — one minimal touch that turns every future fatal into a visible, attributable line. Treats vendored source like a black box but with one diagnostic poke at the boundary. Generalises to any port: Mac, microcontroller, embedded, whatever — the choke point for fatals is almost always one or two functions that you can instrument once and reap for the rest of the port's life.

### 2026-06-13 — toolchain wasm fetch resilience: the "size" symptom hid a service-worker + double-fetch root cause

**Symptom:** On GitHub Pages, Build & Run intermittently aborted with Emscripten's
`Aborted(both async and sync fetching of the wasm failed)` after ~60s — "wasn't an
issue before, happening a lot now." Easy to misread as "cc1.wasm is too big, shrink it."

**Investigation (evidence beat the hypothesis):**
  - `curl` of the live `cc1.wasm` took **69s** — but only because curl sends no
    `Accept-Encoding`, so GH Pages returned the raw **12 MB**. A browser sends
    `gzip` and gets **4.7 MB**. So raw size wasn't the wire cost.
  - Headers showed `x-cache: MISS`. The repo deploys often; **every Pages deploy
    invalidates the Fastly edge** (new etags), so the next visitor pays a cold-origin
    fetch. High deploy cadence kept the edge cold → "happening a lot now."
  - `coi-serviceworker`'s fetch handler ended in `.catch(e=>console.error(e))`, so any
    failed/slow fetch resolved `respondWith()` to **`undefined`** — a hard network error.
  - Emscripten left to fetch its own `.wasm` tries `instantiateStreaming` first; behind
    the SW the reconstructed response can lose `application/wasm`, so streaming throws and
    Emscripten falls back to a **second** full ArrayBuffer fetch. Two sequential cold
    multi-MB fetches, either of which becoming `undefined` → the opaque abort.

**Can we actually "shrink" it?** No — section dump shows 11 MB is the GCC `code`
section with **no debug/name custom sections** (already stripped). The artifact is
irreducible without rebuilding upstream GCC (needs emsdk + source we don't vendor).
gzip already halves the wire size. **HTTP Range parallelism is a dead end here:** GH
Pages serves Range over the *gzip* representation when the client sends `Accept-Encoding:
gzip` (`Content-Range` total == the gzip size), and a partial slice of a gzip stream
can't be decoded standalone — `fetch()` always auto-decompresses Content-Encoding, so
ranged chunks come back garbage. Disabling gzip to range raw bytes triples the wire cost.

**Fix (two parts, both verified):**
  1. **Take fetching away from Emscripten.** `wasmFetch.ts:fetchWasmBinary()` fetches each
     `.wasm` once with retry + backoff, caches the bytes in module scope, and passes them to
     the factory via `Module.wasmBinary`. With `wasmBinary` set Emscripten never touches the
     network — no streaming-MIME path, no double-fetch. Verified: exactly **1** GET per
     `.wasm` in the network panel (a double-fetch would show 2) and a valid `.bin` out.
  2. **Stop the SW swallowing errors.** Patched the vendored `coi-serviceworker.min.js`
     `.catch(e=>console.error(e))` → `.catch(()=>fetch(s))`: on failure it re-fetches the
     original request (a built-in retry) and, on success, returns the real response (sans the
     injected COEP headers, which only the navigation document needs). If re-fetch also throws
     the promise rejects — identical to having no SW, not an opaque `undefined`. **Re-apply
     this patch after any upstream re-vendor** (noted in the file header).

**Pattern to remember:** the loudest number (12 MB) was not the lever. The lever was a
swallowed error × a redundant fetch × a cold edge. Pull the live headers and count the
actual requests before optimizing the thing that looks expensive.

### 2026-05-17 — "N independent copies of one thing" is the bug — the audit lied while production failed
**Context:** I added `cvm_log.h` as a system header (#263) by patching `cc1.ts:loadModule` — the sysroot-mount function used by the Show-ASM path. The Node-side CI audit had its *own* mount function (`scripts/audit-wasm-samples.mjs:mountSysroot`), so I patched that too. Audit went green; every sample compiled.

Hours later the user clicked Build on Glypha and hit `Utilities.c:20:10: error: cvm_log.h: No such file or directory`. The Build path uses a **third** mount function (`cc1.ts:loadToolModule`) — added later when as/ld/Elf2Mac got generalised into a single loader — that I'd never noticed. The audit script's mount function and the browser's *Show-ASM* mount function were in sync; the browser's *Build* mount function was the silent outlier.

**Cause:** Not "I forgot one of three." The actual cause is that **three independent copies of the same logical operation existed at all**. Any incremental change to one carries proportional risk of the others drifting. The audit went green because two of three were correct — exactly the same green you get when all three are correct.

**Action:** Hot-fix (#267) brought the Build path's mount up to date. Then a three-PR refactor chain (#268-270) closed the underlying duplication: one `mountSysroot` helper, one `CVM_SYSTEM_HEADERS` table, one `createPollingWatcher` helper for the worker-poll pattern, one `compileArgs.mjs` for the cc1/as/ld/Elf2Mac argv arrays. The full isomorphic compile harness (#271) — sharing the entire pipeline runner, not just the argv — is the larger conversation tracked separately.

**Pattern to remember:**
  - **"I copy-pasted X into a second place and modified it" is debt at write time, not at edit time.** The second occurrence is the bug. Add a `TODO(dedupe)` or extract immediately; otherwise the third copy WILL appear, and you'll only notice when one drifts.
  - **CI green means each green check is currently green** — it does *not* mean "your edit reached every place it needed to reach." If audit-script and browser-pipeline are independent reimplementations of the same logic, the audit's pass tells you about the audit, not about the browser.
  - **The fix for "I missed one place" is rarely "be more careful next time."** It's "remove the structural possibility of missing a place." Drift-proofing is cheaper than vigilance.
  - The refactor cost was small (3 PRs, ~150 LOC net) and reviewable; the long-tail cost of the next #267-style bug (a 30-minute hot fix during the user's session, plus the trust hit) was almost certainly larger. Pay it down when surfaced.

**Cross-link:** Issue #271 tracks the still-deferred full pipeline-runner extraction. The three refactors here addressed the most-likely-to-drift duplications (sysroot mount, watcher scaffold, argv arrays). The pipeline runner itself is the fourth and biggest.

### 2026-05-15 — Case-fold collisions in macOS-extracted sysroot (Strings.h vs strings.h)
**Context:** First `compileToBin` run against `hello_toolbox.c` failed at cc1 with `fatal error: strings.h: No such file or directory` — even though `sysroot.bin` was mounted in MEMFS at `/sysroot/`.
**Finding:** Two distinct header files coexist in the Retro68 SDK:
  - `/usr/m68k-apple-macos/include/Strings.h` — Mac Toolbox `StringHandle`, `EqualString`, etc.
  - `/usr/m68k-apple-macos/include/strings.h` — BSD-style `strcasecmp`, `strncasecmp`.

  Newlib's `string.h` does `#include <strings.h>` (lowercase, BSD) on line 24. On a case-sensitive filesystem (Linux/Emscripten MEMFS) the lookup resolves to the lowercase variant; on macOS HFS+ (case-insensitive by default) the two files collapse into a single entry — whichever case won extraction-time order. The packed sysroot on our build host (macOS) had `Strings.h` (the Toolbox version) and *no* `strings.h`. MEMFS being case-sensitive then refused the lowercase include.
**Action:** wasm-retro-cc's `build-show-asm-bundle.mjs` now emits a **lowercase alias entry** for any path whose lowercase form isn't already a distinct entry — same byte range in the blob, ~38 alias entries on the headers blob, ~1.7 KB JSON overhead. The on-disk content for `Strings.h` is actually the BSD strings.h (the Toolbox one was lost to the case-collision); fully correct fix would be re-extracting the sysroot on a case-sensitive filesystem. The alias workaround is forward-compatible — it costs nothing once the underlying extraction stops collapsing.

Long-term reminder: any extraction or packaging step that runs on macOS HFS+ should be checked for case collisions on identifiers known to differ only in case (Toolbox Pascal names vs lowercase C convention).

## Archived entries

The entries from 2026-05-07 to 05-09, the first three days, live in
[`docs/archive/LEARNINGS-2026-05-early.md`](docs/archive/LEARNINGS-2026-05-early.md).
They cover the boot disk, BasiliskII, input and extfs work as well as
features that are gone. Code comments that say "LEARNINGS.md 2026-05-08"
mean these.

- [2026-05-09 — Reader URL bar: `:Unix:` is the correct extfs write path; worker can't fetch()](docs/archive/LEARNINGS-2026-05-early.md#2026-05-09--reader-url-bar-unix-is-the-correct-extfs-write-path-worker-cant-fetch)
- [2026-05-09 — Request-ID correlation prevents stale result files](docs/archive/LEARNINGS-2026-05-early.md#2026-05-09--request-id-correlation-prevents-stale-result-files)
- [2026-05-09 — Classic Mac dialog pattern: SetDialogDefaultItem / SetDialogCancelItem](docs/archive/LEARNINGS-2026-05-early.md#2026-05-09--classic-mac-dialog-pattern-setdialogdefaultitem--setdialogcancelitem)
- [2026-05-09 — HCreate/HDelete before HOpen for file-write on `:Unix:`](docs/archive/LEARNINGS-2026-05-early.md#2026-05-09--hcreatehdelete-before-hopen-for-file-write-on-unix)
- [2026-05-09 — Color rendering investigation: `screen win/W/H` is correct and 32bpp](docs/archive/LEARNINGS-2026-05-early.md#2026-05-09--color-rendering-investigation-screen-winwh-is-correct-and-32bpp)
- [2026-05-09 — Copilot CLI v1.0.43 SEA binary: fork→spawn patch required for extensions](docs/archive/LEARNINGS-2026-05-early.md#2026-05-09--copilot-cli-v1043-sea-binary-forkspawn-patch-required-for-extensions)
- [2026-05-08 — Phase-2 precompiled `.code.bin` missing in production](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--phase-2-precompiled-codebin-missing-in-production)
- [2026-05-08 — MacWeather "(baked)" caption was misleading users](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--macweather-baked-caption-was-misleading-users)
- [2026-05-08 — Playground Phase 3: HFS template-splice beats writing an encoder](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--playground-phase-3-hfs-template-splice-beats-writing-an-encoder)
- [2026-05-08 — Worker reboot lifecycle: tear down the weather poller too](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--worker-reboot-lifecycle-tear-down-the-weather-poller-too)
- [2026-05-08 — Playground Phase 2: do the C preprocessor in TypeScript, not in WASM](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--playground-phase-2-do-the-c-preprocessor-in-typescript-not-in-wasm)
- [2026-05-08 — `.code.bin` is misnamed: it's resource-fork-heavy, not data-fork-only](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--codebin-is-misnamed-its-resource-fork-heavy-not-data-fork-only)
- [2026-05-08 — WebAssembly under strict CSP needs `'wasm-unsafe-eval'`](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--webassembly-under-strict-csp-needs-wasm-unsafe-eval)
- [2026-05-08 — Multiversal RIncludes are generated, not source: ship `Multiverse.r` umbrella + named stubs](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--multiversal-rincludes-are-generated-not-source-ship-multiverser-umbrella--named-stubs)
- [2026-05-08 — Emscripten's glue hardcodes the original CMake target name; remap via `locateFile`](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--emscriptens-glue-hardcodes-the-original-cmake-target-name-remap-via-locatefile)
- [2026-05-08 — CodeMirror 6 needs `style-src 'unsafe-inline'`; theme rules ship as inline `<style>` tags](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--codemirror-6-needs-style-src-unsafe-inline-theme-rules-ship-as-inline-style-tags)
- [2026-05-08 — Retro68 RIncludes ship no `Finder.r`; BNDL/FREF/ICN# must be raw `data` resources](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--retro68-rincludes-ship-no-finderr-bndlfreficn-must-be-raw-data-resources)
- [2026-05-08 — Network fetch must run on main thread; the WASM worker's microtask queue is starved](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--network-fetch-must-run-on-main-thread-the-wasm-workers-microtask-queue-is-starved)
- [2026-05-08 — Vite dev needs `Cross-Origin-Embedder-Policy: credentialless` for cross-origin fetches](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--vite-dev-needs-cross-origin-embedder-policy-credentialless-for-cross-origin-fetches)
- [2026-05-08 — System 7 Startup Items: every app runs concurrently, but the LAST one launched is frontmost](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--system-7-startup-items-every-app-runs-concurrently-but-the-last-one-launched-is-frontmost)
- [2026-05-08 — extfs `Unix:` volume isn't reliably mountable in System 7.5.5; bake samples onto `:Shared:` for first-boot reliability](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--extfs-unix-volume-isnt-reliably-mountable-in-system-755-bake-samples-onto-shared-for-first-boot-reliability)
- [2026-05-08 — extfs surfaces as Mac volume `Unix:`, not `Shared:` (bake :Shared: onto the boot disk instead)](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--extfs-surfaces-as-mac-volume-unix-not-shared-bake-shared-onto-the-boot-disk-instead)
- [2026-05-08 — Seeding the Shared Mac volume from JS via Emscripten FS](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--seeding-the-shared-mac-volume-from-js-via-emscripten-fs)
- [2026-05-08 — Mouse/keyboard input requires the main thread to participate in the cyclical lock](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--mousekeyboard-input-requires-the-main-thread-to-participate-in-the-cyclical-lock)
- [2026-05-08 — `modelid` in BasiliskII prefs is `gestaltID − 6`, not the gestalt itself (was likely the bomb)](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--modelid-in-basiliskii-prefs-is-gestaltid--6-not-the-gestalt-itself-was-likely-the-bomb)
- [2026-05-08 — `hls -l` columns are `rsrc data`, not `data rsrc` (rsrc fork was fine all along)](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--hls--l-columns-are-rsrc-data-not-data-rsrc-rsrc-fork-was-fine-all-along)
- [2026-05-08 — Bisection round 2: even SIZE-only + NewWindow bombs (NOT in our code)](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--bisection-round-2-even-size-only--newwindow-bombs-not-in-our-code)
- [2026-05-08 — Bisection round 1: hello-world ALSO bombs with "unimplemented trap"](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--bisection-round-1-hello-world-also-bombs-with-unimplemented-trap)
- [2026-05-08 — End-to-end deploy works; Minesweeper bombs with "unimplemented trap"](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--end-to-end-deploy-works-minesweeper-bombs-with-unimplemented-trap)
- [2026-05-08 — `hls /` is wrong; hfsutils takes Mac-style paths](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--hls--is-wrong-hfsutils-takes-mac-style-paths)
- [2026-05-08 — BasiliskII WASM init contract: ported, boots](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--basiliskii-wasm-init-contract-ported-boots)
- [2026-05-08 — BasiliskII WASM init contract: not single-file, not CDN-pluggable](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--basiliskii-wasm-init-contract-not-single-file-not-cdn-pluggable)
- [2026-05-08 — Boot disk: build our own (System 7.5.5 from archive.org)](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--boot-disk-build-our-own-system-755-from-archiveorg)
- [2026-05-08 — Boot disk plumbing: System 7.5.5 has no public single-file URL](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--boot-disk-plumbing-system-755-has-no-public-single-file-url)
- [2026-05-08 — BasiliskII WASM is GPL-2.0, not Apache-2.0](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--basiliskii-wasm-is-gpl-20-not-apache-20)
- [2026-05-08 — GitHub Pages can't set COOP/COEP; SAB needs a service-worker shim](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--github-pages-cant-set-coopcoep-sab-needs-a-service-worker-shim)
- [2026-05-08 — Use the official Pages actions, not gh-pages branch pushes](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--use-the-official-pages-actions-not-gh-pages-branch-pushes)
- [2026-05-08 — Chicago web font: no clean CDN, fall back to a stack](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--chicago-web-font-no-clean-cdn-fall-back-to-a-stack)
- [2026-05-08 — Installing hfsutils inside the Retro68 container](docs/archive/LEARNINGS-2026-05-early.md#2026-05-08--installing-hfsutils-inside-the-retro68-container)
- [2026-05-07 — Retro68 distribution: Docker image, not tarballs](docs/archive/LEARNINGS-2026-05-early.md#2026-05-07--retro68-distribution-docker-image-not-tarballs)
- [2026-05-07 — Retro68 .APPL artifact may be 0 bytes](docs/archive/LEARNINGS-2026-05-early.md#2026-05-07--retro68-appl-artifact-may-be-0-bytes)
- [2026-05-07 — Retro68 toolchain file path](docs/archive/LEARNINGS-2026-05-early.md#2026-05-07--retro68-toolchain-file-path)
- [2026-05-07 — "Startup Items" only auto-launches from the boot volume's blessed System Folder](docs/archive/LEARNINGS-2026-05-early.md#2026-05-07--startup-items-only-auto-launches-from-the-boot-volumes-blessed-system-folder)
- [2026-05-07 — Infinite Mac WASM artifacts are vendored in git, not released](docs/archive/LEARNINGS-2026-05-early.md#2026-05-07--infinite-mac-wasm-artifacts-are-vendored-in-git-not-released)
