# Architecture

_Last updated: 2026-09-24._

The technical shape of `classic-vibe-mac` as it stands today. Companion
docs: [`PLAYGROUND.md`](./PLAYGROUND.md) for the in-browser
resource-fork editor design rationale (Epic #21), and
[`AGENT-PROCESS.md`](./AGENT-PROCESS.md) for the dev workflow this
project has converged on. See also
[`DEVELOPMENT.md`](./DEVELOPMENT.md) for the actual iteration loops,
[`archive/PRD.md`](./archive/PRD.md) for the original (archived) product plan, and [`LEARNINGS.md`](../LEARNINGS.md)
for the running gotcha log.

## The big picture

A static GitHub Pages site boots a 1990s Macintosh in the visitor's
browser tab. By default there is no relay and no auth; the site ships
HTML + JS + WASM + a chunked HFS disk image, and every byte after
that runs in the user's tab. The one opt-in exception is AppleTalk
zone networking, which the main thread enables only when `?zone=` is
present and a relay base URL was compiled in.

```text
                         visitor's browser tab
  +--------------------------------------------------------------+
  |  index.html  -> coi-serviceworker (1st nav reload)           |
  |       |                                                      |
  |       v                                                      |
  |  Vite-built TS host  (src/web/src/main.ts + emulator-loader) |
  |   - draws System 7 chrome                                    |
  |   - HEAD-checks chunked manifest                             |
  |   - spawns Web Worker (type:'module')                        |
  |   - rAF loop: SAB framebuffer -> putImageData                |
  |   - console pane, URL-request poller                         |
  |   - optional ?zone=<name> -> EthernetZoneProvider            |
  |       |                              |                       |
  |       | postMessage({ start }); worker pushes console_data   |
  |       |                              | WebSocket frames      |
  |       v                              v                       |
  |  +--------------------------------------------------------+  |
  |  | Web Worker (emulator-worker.ts)                        |  |
  |  |   - allocates SABs (video, videoMode, input ring)      |  |
  |  |   - chunked-disk reader (synchronous XHR per 256KiB)   |  |
  |  |   - exposes globalThis.workerApi (EmulatorWorkerApi)   |  |
  |  |   - import('/emulator/BasiliskII.js')                  |  |
  |  |       |                                                |  |
  |  |       v                                                |  |
  |  |  +--------------------------------------------------+  |  |
  |  |  | BasiliskII.wasm  (Quadra 650, 68040)            |  |  |
  |  |  |   - Emscripten FS: ROM, prefs, /Shared/         |  |  |
  |  |  |     extfs mount surfaces as guest "Unix:" vol   |  |  |
  |  |  |       |                                          |  |  |
  |  |  |       v                                          |  |  |
  |  |  |  +--------------------------------------------+ |  |  |
  |  |  |  | System 7.5.5 boot disk (HFS)              | |  |  |
  |  |  |  |   :System Folder:Startup Items: empty      | |  |  |
  |  |  |  |     (sample's .bin lives on a secondary    | |  |  |
  |  |  |  |     disk mounted at Build & Run time —     | |  |  |
  |  |  |  |     boot disk stays clean across samples)  | |  |  |
  |  |  |  |   vanilla image, no apps preinstalled      | |  |  |
  |  |  |  +--------------------------------------------+ |  |  |
  |  |  +--------------------------------------------------+  |  |
  |  +--------------------------------------------------------+  |
  +-------------------------------+------------------------------+
                                  |
                                  | optional AppleTalk relay
                                  v
                     Cloudflare Durable Object (EthernetZone)
```

If zone networking is active, the main thread also allocates an
optional `ethernetRxBuffer` `SharedArrayBuffer` (~24.3 KiB) and passes
it in the worker `start` message. If not, that path stays stubbed.

Data flows both ways across the JS/Mac boundary, but the rule is:
**JS owns the network**, Mac owns the rendering and event loop. Any
fetch happens on the page's main thread and the bytes get written into
the worker's `/Shared/` extfs mount; the Mac side polls for the file
and reads it. There is no socket inside the Mac. (The original driver
for this, the MacWeather poller hitting `api.open-meteo.com`, retired
with MacWeather in #276.)

## The boot pipeline

What happens between "user navigates" and "Mac canvas shows the
Welcome placeholder, ready for Build & Run."

1. **First navigation** lands on `index.html`. `coi-serviceworker.min.js`
   loads as a non-module `<script>` at the top of `<head>`, registers a
   service worker, and triggers exactly one page reload. The second
   navigation is cross-origin isolated — `crossOriginIsolated === true`,
   `SharedArrayBuffer` constructable. Vite dev sets COOP/COEP itself
   (`Cross-Origin-Opener-Policy: same-origin`,
   `Cross-Origin-Embedder-Policy: credentialless` — see
   [`LEARNINGS.md`](../LEARNINGS.md) on why `credentialless`, not
   `require-corp`, in dev). GitHub Pages can't set headers, so the SW
   shim fakes them client-side.
2. **`emulator-loader.ts`** mounts a period progress bar inside
   `#emulator-canvas-mount`, gates on `crossOriginIsolated`, and
   HEAD-checks `${bootDiskUrl}.json` (the chunked manifest). If the
   manifest's missing it falls cleanly to STUB.
3. **Worker spawn.** `new Worker(new URL('./emulator-worker.ts',
   import.meta.url), { type: 'module' })`. The loader posts a start
   message with manifest URL, ROM URL, screen + RAM config, and — if
   zone networking is active — the optional `ethernetRxBuffer` SAB.
4. **Worker init.** Allocates three `SharedArrayBuffer`s (plus a
   4-byte pause flag, which the main thread normally supplies):
   - **video framebuffer** — sized to `screenWidth * screenHeight * 4`
     (BGRA out of WASM, RGBA into canvas; the loop does the swizzle).
   - **videoMode** — 40 bytes (10 × Int32) of metadata so a mid-boot resolution
     change can be relayed without re-allocating.
   - **input ring** — `Int32Array` whose offsets match Infinite Mac's
     `InputBufferAddresses` exactly. The four-state cyclical lock
     (`READY_FOR_UI_THREAD` → `UI_THREAD_LOCK` →
     `READY_FOR_EMUL_THREAD` → `EMUL_THREAD_LOCK`) is
     `Atomics.wait`/`Atomics.notify` on index 0; the layout has to
     match the WASM ABI byte-for-byte or mouse coords arrive
     transposed. (Names mirror `emulator-worker-types.ts`.)
5. **Disk + prefs into Emscripten FS.** Worker reads ROM via
   `fetch().arrayBuffer()`, renders the prefs template (the `BASE_PREFS`
   string in `emulator-worker.ts`, including the load-bearing
   `modelid 30` — `gestaltID − 6` for Quadra 650; getting that wrong
   bombs boot with "unimplemented trap"; see [`LEARNINGS.md`](../LEARNINGS.md)),
   then mounts the chunked boot disk via the disks API. The chunked
   reader does **synchronous** XHR — BasiliskII calls `disk.read()`
   from inside Wasm, on the worker thread, and expects bytes back
   before the call returns. 256 KiB chunks, 1 in flight at a time.
6. **`import('/emulator/BasiliskII.js')`.** Emscripten ES-module
   factory. Calls `globalThis.workerApi.*` for video blits, idle
   waits, input polling. `globalThis.workerApi` must match upstream
   `EmulatorWorkerApi` exactly — that interface is the WASM ABI.
7. **Boot.** System 7.5.5 paints, blesses its System Folder, runs
   Startup Items (empty by default — the boot disk no longer
   auto-launches anything). The sample the visitor picked is
   mounted on a fresh secondary disk and auto-launches from there.

Total wall time on the deployed site: ~5-10s on a warm cache.

## The two-way `:Shared:` data flow

The project's most distinctive feature, and the part that took the most
debugging. There are **two** parallel paths and they don't behave the
same.

### JS → Mac: `:Shared:` baked at build time (works)

`scripts/build-boot-disk.sh` takes a `--shared-dir` argument (CI
passes `src/web/public/shared`), `hmount`s the System 7.5.5 image,
copies that directory's files into the boot volume's `:Shared:`
folder, and re-chunks. The guest then reads them with a plain
`HOpen(0, 0, "\p:Shared:<name>", fsRdPerm, ...)` straight off the
boot disk. **Reliable.** Reader used this for its bundled HTML pages;
since Reader retired (#276) and `src/web/public/shared/` no longer
exists, the step is a no-op and the boot disk ships vanilla. The
plumbing is still there if a sample needs baked data again.

### JS → Mac: `/Shared/` extfs runtime (partial)

BasiliskII has an "extfs" pref that exposes a host directory as a Mac
volume. We mount `/Shared/` from the Emscripten FS. The Mac sees it
as a volume named `The Outside World`, the name Infinite Mac's build
gives it. (Stock BasiliskII says `Unix`, and so do older notes here and
in `LEARNINGS.md`.) The plumbing works, but in System 7.5.5 the
volume isn't always in the VCB chain at app launch — `HOpen` returns
`-35 nsvErr` non-deterministically. **Treat this as best-effort.**
The retired MacWeather app two-tiered around this: try
`:Unix:weather.json` live first, fall back to baked
`:Shared:weather.json`.

### Mac → JS: extfs writes the worker pushes (works)

Same `/Shared/` mount, other direction. The Mac writes a file via
`FSWrite` to `The Outside World:foo`, and the worker reads `/Shared/foo`
and posts it to the page. The page can't ask for it: once the emulator's
main loop is running, the worker never reads messages sent to it. The
same primitive carries the `cvm_log()` debug console below, and was built
for the URL-bar request/response channel (Reader, #14). Pixel Pad's drawing
export (#17) used it too, before Pixel Pad retired in #276.

### Mac → JS: URL bar request/response

This one polls, so with the current emulator core its messages go
unanswered. Nothing depends on it today; push from the worker instead if
you revive it.

Reader (retired in #276) was the only app that used this, but the host
side still runs: `emulator-loader.ts` starts `shared-poller.ts` on
every boot. Reader's URL bar used `:Unix:__url-request.txt` as a request inbox. The
Mac writes `<requestId>\n<url>\n` via `FSWrite`; `shared-poller.ts`
asks the worker to `poll_url_request` every 500 ms. When a request
appears, the main thread fetches the URL, cancelling any older in-flight
fetch with an `AbortController`, and writes the HTML response to
`:Unix:__url-result-<id>.html`. Reader polled for that exact filename and
read it when it appeared. The request ID is load-bearing: it correlates
replies and prevents stale responses from a previous URL from being
misread as the current one.

The fetch runs on the host page, not in the worker. BasiliskII spends
long stretches in `Atomics.wait`; a worker-local `fetch()` needs
microtasks to resolve, so the worker can starve its own network
promises. Let the main thread own the network.

### Mac → JS: `cvm_log()` debug console

Samples that `#include "cvm_log.h"` (from `src/app/wasm-debug-console/`;
`wasm-bounce`, `wasm-mdpad`, `wasm-glypha3` and a handful of others use it) append lines to
`The Outside World:__cvm_console.log` via `FSWrite`. The emulator worker
creates that file before boot, checks its size twice a second from the
callbacks BasiliskII makes every frame, and posts
`{ type: "console_data", bytes, reset }` with only the new tail.
`console-watcher.ts` decodes MacRoman, splits on newlines, and appends to
the Output panel's Console tab. `reset` means the file shrank (the guest
called `cvm_log_reset()`), so the pane is cleared first.

(This replaced the Pixel Pad `__drawing.bin` / `drawing-watcher.ts`
channel, which went away with Pixel Pad in #276.)

### The visibility issue is real

Don't paper over it. If you're designing something that needs
**writes the Mac sees in the same boot** (host writes a file, the Mac
reads it without a reboot), the extfs path is unreliable today.
Either bake the data onto `:Shared:` at build time and reboot, or
two-tier with a baked fallback. There's a long-standing question on
whether it's a 7.5.5 trap-table issue, a pref-syntax issue, or a
timing issue (`extfs` mount happening after `:System Folder:Startup
Items:` scan). Resolving it is on the TODO list but not blocking the
playground (which uses worker re-spawn + a fresh secondary disk per
build — see [`PLAYGROUND.md`](./PLAYGROUND.md) Phase 3).

## The Ethernet relay (optional)

This path is opt-in. If the page URL has `?zone=<name>` and the build
was produced with `VITE_ETHERNET_WS_BASE`, the main thread enables an
AppleTalk-over-WebSocket relay. If either is missing, BasiliskII's
ethernet hooks stay stubbed and System 7 boots exactly as before.

### RX ring buffer in a SAB

`src/web/src/ethernet.ts` is the shared, no-DOM transport core. The main
thread allocates `ethernetRxBuffer: SharedArrayBuffer(ETHERNET_RX_SAB_SIZE)`
and passes it in the worker `start` message. Layout: 8 header bytes
(`writeIdx`, `readIdx`) plus 16 fixed slots × 1516 bytes, so about
24.3 KiB total. It's a strict single-producer/single-consumer ring:
`rbPush(sab, frame)` runs only on the main thread (WebSocket `message`),
`rbPop(sab, buf)` only on the worker thread (BasiliskII's `etherRead()`),
and the indices use unsigned arithmetic (`>>> 0`) so Int32 wrap-around
is harmless.

### TX path

BasiliskII's `etherWrite()` copies a frame out of the WASM heap and
calls the worker bridge, which posts `{ type: "ethernet_frame", dest,
data }` to the main thread. `EthernetZoneProvider`
(`src/web/src/ethernet-provider.ts`) maintains the zone WebSocket,
auto-reconnects, and sends that JSON to the relay. On the relay side,
`worker/ethernet-zone.ts` hosts the `EthernetZone` Durable Object, which
routes by MAC: broadcast for `*` and `AT`, unicast for specific
destination MACs.

### RX path

Incoming WebSocket frames land on the main thread. `EthernetZoneProvider`
pushes each one into the ring with `rbPush(rxSab, frame)` and then calls
`signalEthernetInterrupt()` so the worker wakes up just like it does for
other host-driven interrupts. BasiliskII's `etherRead()` drains the ring
with `rbPop(rxSab, buf)` and copies the bytes back into the WASM heap.

### Deployment / absence behavior

The relay worker lives under `worker/`, with `worker/wrangler.toml`
providing the Wrangler v3 deployment config. This path is deliberately
optional: no `?zone=`, no `VITE_ETHERNET_WS_BASE`, no networking setup,
no boot failure — the emulator just keeps its stub ethernet methods and
runs normally.

## The multi-app model

`src/app/` is a flat directory of in-browser-compiled samples — one
subdirectory per Mac app. See
[`src/app/README.md`](../src/app/README.md) for the canonical guide +
the per-sample Toolbox-surface matrix.

```
src/app/
  CMakeLists.txt              -> aggregator scaffolding (no apps under
                                 add_subdirectory() any more; #276
                                 retired the Reader/MacWeather/HelloMac
                                 /PixelPad/MarkdownViewer precompiled
                                 path in favour of in-browser compile)
  wasm-hello/
    hello.c                   minimal "DrawString" sample, the floor
                              of the shelf
  wasm-hello-window/
    hello.c                   GetNewWindow + BeginUpdate/EndUpdate
    hello.r                   WIND resource + signature + SIZE
  wasm-mdpad/
    mdpad.c                   split-pane Markdown editor + live preview
    mdpad.r                   MBAR/MENU + Open/Save + signature 'CVMD'
  wasm-glypha3/                first vendored 3rd-party period app
    Main.c / Enemy.c / Graphics.c / Interface.c / Play.c /
    Prefs.c / SetUpTakeDown.c / Sound.c / Utilities.c
    Externs.h
    glypha3.r                 2.7 MB upstream Rez (sprites + snds + ...)
    LICENSE.upstream          softdorothy/Glypha3 MIT
  …
```

26 wasm-* samples today (as of #310). Production samples compile
in-browser via `wasm-cc1` + `wasm-rez` (see "Build & Run" in
[`HOW-IT-WORKS.md`](./HOW-IT-WORKS.md)), not via Retro68 at CI time.

Each sample:

- has its own four-letter creator code (`CVHL` Wasm Hello,
  `CVWP` Wasm WordPad, `CVMD` Wasm Markdown, `CVGl` Glypha III, …)
  declared in `SAMPLE_PROJECTS` in
  `src/web/src/playground/types.ts` + emitted via a `data 'CVxx' (0)`
  Owner-signature resource in the sample's `.r`. The Finder pairs the
  app's MacBinary type/creator with the signature on launch so the
  binding holds end-to-end. (Without the signature, Finder binding
  silently no-ops — see [`LEARNINGS.md`](../LEARNINGS.md) on
  BNDL/FREF/ICN#.)
- may have an `.r` file (most do — WIND, MENU, MBAR, SIZE etc.) or be
  pure-C with no resources (`wasm-hello`, `wasm-hello-multi`).
- pure-C engine code (used to be `html_parse.c` / `weather_parse.c`)
  can sit alongside the Toolbox shell and host-compile via
  `tests/unit/` for sub-second unit-test feedback. The samples that
  shipped this style (Reader, MacWeather) retired in #276; the
  scaffolding remains in `tests/unit/` for whoever wants to ship a
  next-generation host-testable sample.

Adding a sample is documented in
[`docs/VENDORING-A-MAC-APP.md`](./VENDORING-A-MAC-APP.md) for
third-party imports, or `src/app/README.md` for a hand-rolled one.
Local pre-push smoke test for either case: `npm run audit:wasm-e2e --
<sample>` runs the full `.c` + `.r` compile path in ~1.5 s.

### Vendored-app fork composition (PathB)

The simple case is "one user `.r` per sample": wasm-rez compiles it,
and the result splices over the resource fork of the MacBinary that
cc1 → as → ld → Elf2Mac just produced in memory. For large
third-party apps that ship their own precompiled resource bundle
alongside the user's editable `.r`, a `SAMPLE_PROJECTS` entry can
declare a `precompiledForkAssets` list. The pipeline
(`runBuildMixedCAndR` in `projectBuild.ts`):

```
   user .r -> wasm-rez --+
                         +--> mergeUserForkWithPrecompiledAssets
   precompiledForkAssets +       mergeResourceForks([user, ...prebuilt])
   (fetched from                  (default onConflict: "first" = user wins)
    sample-projects/)                     |
                                          v
   Elf2Mac MacBinary (in memory) --> spliceResourceFork (build.ts)
                                     mergeResourceForks([base, user],
                                       { onConflict: "last" } = user wins)
```

One merger, explicit precedence. Both steps call
[`src/web/src/playground/resourceForkMerger.mjs`](../src/web/src/playground/resourceForkMerger.mjs)
(#285), the only resource-fork decoder/encoder/merger in the tree.
`mergeResourceForks(forks, { onConflict })` takes N forks; `"first"`
(the default) keeps the earliest fork's copy of a duplicate
`(type, id)`, `"last"` keeps the latest's. Array order separately
decides the output type order, which is why `spliceResourceFork`
passes the C-built fork first (libretrocrt's CODE / RELA / SIZE lead
the type list, and its map attributes carry through) and asks for
`"last"` so the `.r` side still wins. The encoder writes one canonical
layout: data at offset 256, types in first-seen order, IDs ascending
within a type, fork header copied into the map header. Until 2026-09
`build.ts` had its own private second-fork-wins merger; the shared
encoder reproduces its bytes exactly, so consolidating didn't change
any built app (see LEARNINGS, "Two resource-fork mergers").
[`scripts/splice-bin.mjs`](../scripts/splice-bin.mjs) (#294) makes the
same call as `build.ts` for offline inspection; see
[`docs/DEBUGGING-VENDORED-APPS.md`](./DEBUGGING-VENDORED-APPS.md)
Recipe 3.

No sample declares `precompiledForkAssets` today. Glypha III briefly
needed it (#280) before it turned out wasm-rez could just compile the
full upstream `.r` directly after #287's `STACK_SIZE` bump; the
infrastructure stays for future binary-only imports. (See LEARNINGS
Key Story #10.)

A related but separate mechanism is `binaryAssets`. `wasm-icon-gallery`
ships `icons.rsrc.bin` that way: it is not merged into the app's
fork at all. The HFS patcher writes it to the secondary disk as its
own resource-only file (`Icons`, suffix dropped) next to the app, and
the app opens it with `OpenResFile`. Samples with `binaryAssets` skip
the custom floppy icon.

## The CI pipeline

`.github/workflows/build.yml`. End to end, ~3-4 min on a warm
runner.

```text
push / PR ----+-> apt install hfsutils
              |
              +-> NO_STARTUP_ITEMS=1 scripts/build-boot-disk.sh "" ... \
              |       --shared-dir src/web/public/shared
              |     - download System 7.5.5 from archive.org (cached, SHA-256 pinned)
              |     - no apps to install (first arg is empty)
              |     - :Shared: seeding is a no-op while that dir is absent
              |     - scripts/write-chunked-manifest.py: 256KiB chunks,
              |       blake2b-16 salted "raw", JSON manifest matching
              |       EmulatorChunkedFileSpec
              |       => dist/system755-vibe.dsk{,.json}, dist/system755-vibe-chunks/
              |     - failure: a warning on PRs, stops the run (and so the
              |       deploy) on main
              |
              +-> Vite build (src/web/) with VITE_BASE=/<repo>/
              |     - verifies the vendored wasm-rez blobs
              |     - copies dist/system755-vibe.dsk{,.json} + chunks
              |       into src/web/dist/
              |
              +-> if main + non-PR:
                    actions/upload-pages-artifact + actions/deploy-pages
                    => https://<user>.github.io/<repo>/
```

The samples themselves are not built in CI. Their sources ship with
the site and compile in the visitor's tab at Build & Run time; the
secondary disk they land on starts from `empty-secondary.dsk`
(committed under `src/web/public/playground/`, regenerated by
`scripts/bake-empty-secondary.sh`).

PRs run the full build for CI signal; only `main` deploys. Algorithm
for the chunked manifest is ported from
`mihaip/infinite-mac@30112da0db :: scripts/import-disks.py`.

## Browser APIs we depend on

| API | What for | Notes |
|-----|----------|-------|
| `SharedArrayBuffer` | video framebuffer + input ring shared with worker; optional Ethernet RX ring | Hard requirement for the emulator core. The Ethernet ring is only allocated when zone networking is active, but it still needs cross-origin isolation. |
| `Atomics.wait` / `Atomics.notify` / `Atomics.store` | the four-state input lock between UI and worker; optional ethernet interrupt wake-up | Cyclical lock for input, plus the same wake/signal pattern for `signalEthernetInterrupt()`. The layout still has to match Infinite Mac's `InputBufferAddresses` byte-for-byte. |
| `WebSocket` | optional AppleTalk zone relay on the main thread | Only active when `?zone=` is present and `VITE_ETHERNET_WS_BASE` was compiled in. |
| COOP `same-origin` + COEP `require-corp` (or `credentialless` in dev) | gate for SAB | Vite sets dev headers; GH Pages uses the `coi-serviceworker` shim. |
| Web Worker `type: 'module'` | spawn `emulator-worker.ts` with ES `import()` | All evergreen browsers. Safari got module workers in 15 (2021). |
| `IndexedDB` | playground's editor persistence (Epic #21 Phase 1) | Detect availability — Firefox PB disables it; fall back to in-memory + banner. |
| Synchronous XHR (in worker) | the chunked-disk `read()` BasiliskII calls from Wasm | Deprecated on the main thread; still allowed in workers. |

## What we deliberately avoid

The hard project constraint, restated by the user every time it
matters: **everything runs as JavaScript in the visitor's browser. No
server infrastructure.** Two closed Epics make this concrete:

- **[Epic #12](https://github.com/khawkins98/classic-vibe-mac/issues/12)**
  proposed real Mac TCP/IP via a WebSocket relay. Killed by the
  five-reviewer pass. Three independent show-stoppers:
  Cloudflare's Self-Serve §2.2.1(j) explicitly forbids "VPN or other
  similar proxy services," BasiliskII's `ether js` mode emits L2
  Ethernet frames so a real bridge needs a SLIRP-class userland TCP
  stack on the relay (not "100-200 lines TS"), and iCab 2.x is
  actively-licensed shareware so vendoring it would be unauthorized
  redistribution.
- **[Epic #19](https://github.com/khawkins98/classic-vibe-mac/issues/19)**
  proposed an in-browser IDE with full C compilation. Killed by the
  five-reviewer pass. The two header-line failures: Phase 2C needed
  GitHub OAuth `repo` scope (full read/write on every repo the user
  is in — disproportionate and only achievable via a token-exchange
  relay, which is a backend), and Phase 3 silently assumed an
  in-browser HFS writer that doesn't exist anywhere in the stack.
  **Update (2026-05-15):** the *compilation* part of Epic #19
  shipped after all — via a different path. Instead of porting GCC
  from scratch (the closed Epic's 4-9 engineer-month estimate), we
  wasm-compile Retro68's existing cc1/as/ld/Elf2Mac binaries and
  orchestrate them from JavaScript. The auth/HFS issues from the
  original Epic still hold; that's why the in-browser-built path
  ends at "download .bin / hot-load into running Mac", not "commit
  to your fork." See PLAYGROUND.md § Epic #19 follow-up.

The constraint isn't a religious one — it's an architectural one
about staying within the deploy target (GitHub Pages, free, no auth,
no abuse surface). When something can't be done in the browser it
either gets reframed (Epic #19 → Epic #21, resource-fork-only, no
GCC, no auth) or deferred indefinitely.

The same constraint rules out, in advance: OAuth flows that need a
secret, custom DNS, VPN/relay services, server-side compilation,
shared databases, anything that puts the maintainer's account or
infra on the line for an abuse complaint. If you find yourself
proposing a worker that proxies anything, stop and re-read this
section.

Two more standing non-goals: editor state stays in the visitor's
IndexedDB with no cloud sync, and the emulated target stays System
7.5.5 on 68k (Basilisk II). Mac OS 9 / PPC via SheepShaver is a
stretch goal at most, because it needs a ROM that isn't freely
redistributable.
