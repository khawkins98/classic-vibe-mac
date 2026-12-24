# Changelog

All notable user-visible changes to classic-vibe-mac are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
The project deploys continuously from `main` and has no versioned releases,
so history below is grouped into dated milestones instead of version numbers.

**Maintaining this file:** if your PR changes something a user or contributor
would notice (a feature, a behaviour change, a bug fix, a removal), add a line
under `[Unreleased]` in the right group (Added / Changed / Fixed / Removed),
linking the PR number. Skip pure refactors, test-only changes and dependency
bumps. When a batch of work lands, a maintainer can move `[Unreleased]` into a
new dated section.

## [Unreleased]

### Added

- Your app opens by itself after Build & Run. Snake waits for an arrow key before moving ([#391](https://github.com/khawkins98/classic-vibe-mac/pull/391)).
- Opening a share link, or a hand-over from wasm-retro-cc, asks before replacing edits you've saved to that file ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Opening a `.zip` asks before replacing files you've edited ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- `.zip` exports of duplicated projects can be opened in another browser, which recreates the project ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Reset now works on duplicated projects, restoring from the sample they came from ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- CI checks PR titles for Conventional Commits and typechecks `src/web` ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Picker blurbs for the five samples that lacked one (glypha3, arkanoid, mdpad, icon-gallery, debug-console) ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Plain-English hints under common compiler and linker errors in the build log ([#334](https://github.com/khawkins98/classic-vibe-mac/issues/334), [#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- `CHANGELOG.md`; the original PRD is archived at `docs/archive/PRD.md` ([#359](https://github.com/khawkins98/classic-vibe-mac/pull/359)).

### Changed

- Duplicated projects get their own app name on the Mac, instead of the sample's ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Share explains what the link includes, and points to Download for projects and files of your own. Those links never worked in anyone else's browser ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- The README is under a third of its former length and organised by what you want to do ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- CI builds the boot disk without the Retro68 container, and a failed boot disk now blocks the deploy ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Sample source files are discovered automatically from `src/app/wasm-*/`; `SEED_FILES` is gone ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- One resource-fork merger with explicit precedence replaces the two that disagreed ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Ethernet relay: the public `/list` endpoint is removed; rate limits keyed by a stable per-socket id ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Build tools and the zip library now load on first use; the entry chunk is ~15% smaller ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- Ethernet relay hardened: frame/size/rate limits, per-zone socket cap, MAC validation, Durable Object hibernation, client backoff ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- Accessibility: palettes behave as dialogs (focus, Escape, focus return), keyboard-operable window controls, labelled menus, focus rings, AA-contrast muted text ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- Docs brought in line with the in-browser pipeline: ARCHITECTURE, HOW-IT-WORKS, PLAYGROUND, DEVELOPMENT, TROUBLESHOOTING, CONTRIBUTING, `src/app/README.md` ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358), [#359](https://github.com/khawkins98/classic-vibe-mac/pull/359)).

### Removed

- `shared-poller.ts`, the host side of the retired Reader's URL bar ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).

### Fixed

- The Mac's colours are right. Red and blue were swapped on the whole screen ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- The Mac starts on a first visit in WebKit, Safari's engine ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- In Firefox and Safari, the first click on the Mac no longer moves the screen mid-click ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- On tablets the Mac opens below the editor, not partly off-screen ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- Build errors are marked on the right line, keep their text after the first build, and scroll into view ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- A misspelled function is reported as an error where it's called ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- Accents, dashes and curly quotes show correctly on the Mac ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- The creator code you choose when duplicating a project is applied to the app ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- A `.r` file added to a C-only sample is compiled ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- Wasm Dialog no longer crashes, and File > New clears the page in the Notepad, Markdown and WordPad samples ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- A short share link can no longer freeze the tab ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- Builds with an Ethernet relay can connect to it ([#390](https://github.com/khawkins98/classic-vibe-mac/pull/390)).
- The "What just happened?" window no longer says the Mac is back up while it's still starting ([#389](https://github.com/khawkins98/classic-vibe-mac/pull/389)).
- The Mac starts on a first visit to the site. About half of first visits needed a manual reload ([#388](https://github.com/khawkins98/classic-vibe-mac/pull/388)).
- Build & Run no longer stays locked until reload when the Mac can't start ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Quick clicks, trackpad taps and touch taps register on the Mac, and land where you tapped ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- The whole Mac screen fits its window. The Mac's menu bar was cut off ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- The notice about browser-reserved shortcuts no longer shows in browsers that don't need it ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Opening a link to a project you don't have says so, instead of showing Wasm Hello ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Outdated on-screen text, including features marked "coming" that already work ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- The Debug Console shows `cvm_log()` output from the running Mac, including after a reboot. Before, nothing your app logged ever arrived ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- A dropped connection no longer corrupts the running Mac's disk. Failed reads are retried, and if that doesn't help the Mac stops with an explanation ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Work opened from a `.zip` or handed over from wasm-retro-cc is no longer replaced by the stock sample after a site update. Sample files saved before the app tracked edits are now kept too, so use Reset to get their latest version ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- A hand-over from wasm-retro-cc opens the file it brought, even if another project was open last time ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Sample files that fail to download after an update are retried on the next visit instead of staying out of date ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Duplicated projects: the Icon Gallery finds its icons, exported `.zip`s re-import, and the project menu lists them ([#386](https://github.com/khawkins98/classic-vibe-mac/pull/386)).
- Open Quickly shows “No matching files” and keeps the search field focused when Enter has no match to open ([#379](https://github.com/khawkins98/classic-vibe-mac/issues/379), [#380](https://github.com/khawkins98/classic-vibe-mac/pull/380), [#382](https://github.com/khawkins98/classic-vibe-mac/pull/382)).
- Shared files retain subsequent saved edits on reload. Empty files round-trip, and invalid link contents leave the stored copy intact ([#381](https://github.com/khawkins98/classic-vibe-mac/pull/381)).
- A failed browser-storage read no longer lets the bundled copy overwrite your saved file, at startup or on open ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Reset can no longer be undone by an autosave that was already pending ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Sticky Note and Color had creator codes shared with Snake and Cursor; the sample audit now rejects duplicates ([#362](https://github.com/khawkins98/classic-vibe-mac/pull/362)).
- Wrong length bytes in 16 hand-written Pascal strings across the samples, plus an out-of-bounds write in wasm-multiwin and a disposed-port draw in wasm-dialog ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- Double-clicking Build / Build & Run could start overlapping builds ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- The disk patcher corrupted the root folder's dates; the resource-fork decoder misread forks with a non-standard type-list offset ([#358](https://github.com/khawkins98/classic-vibe-mac/pull/358)).
- Added source files stay visible after edits, compile with the project, and survive ZIP export and import for bundled samples ([#377](https://github.com/khawkins98/classic-vibe-mac/issues/377), [#383](https://github.com/khawkins98/classic-vibe-mac/pull/383)).

## 2026-06: Maintenance

### Fixed

- Toolchain wasm fetch is now resilient to GitHub Pages hiccups ([#346](https://github.com/khawkins98/classic-vibe-mac/pull/346)).

### Changed

- Dependabot now waits 14 days before proposing updates and groups `/src/web`
  minor/patch bumps ([#347](https://github.com/khawkins98/classic-vibe-mac/pull/347)).
  Routine dependency bumps (CodeMirror, dev deps, Actions) landed throughout May and June.

## 2026-05-18: Playground UX and onboarding

### Added

- A welcome modal with a "vibe-code a Mac app" pitch and a sample gallery ([#307](https://github.com/khawkins98/classic-vibe-mac/pull/307)).
- Project management: New file, Duplicate as new project ([#319](https://github.com/khawkins98/classic-vibe-mac/pull/319), [#320](https://github.com/khawkins98/classic-vibe-mac/pull/320)).
- Editor navigation: CodeWarrior-style Routines popup and Open Quickly (⌘P / ⌘D) ([#321](https://github.com/khawkins98/classic-vibe-mac/pull/321), [#322](https://github.com/khawkins98/classic-vibe-mac/pull/322), [#325](https://github.com/khawkins98/classic-vibe-mac/pull/325)).
- Shareable project URLs via a Share button and `?p=&f=&c=` deep links ([#337](https://github.com/khawkins98/classic-vibe-mac/pull/337)).
- Guided tours from `@cvm-step` annotations, and "Try this next" cards after a successful build ([#338](https://github.com/khawkins98/classic-vibe-mac/pull/338), [#339](https://github.com/khawkins98/classic-vibe-mac/pull/339)).
- Fullscreen-Mac mode on Chromium ([#331](https://github.com/khawkins98/classic-vibe-mac/pull/331)).
- Debug Console filter, keyword highlighting and empty-state hint ([#326](https://github.com/khawkins98/classic-vibe-mac/pull/326)).
- `wasm-mdpad` Markdown editor sample with Open / Save / Save As ([#296](https://github.com/khawkins98/classic-vibe-mac/pull/296), [#305](https://github.com/khawkins98/classic-vibe-mac/pull/305)).
- `docs/HANDBOOK.md`, an end-user manual for the playground ([#323](https://github.com/khawkins98/classic-vibe-mac/pull/323)).

### Changed

- ⌘-shortcuts are routed by the active pane (emulated Mac vs host page) ([#327](https://github.com/khawkins98/classic-vibe-mac/pull/327)).
- The build progress window shows running elapsed time and splits "Fetching toolchain" from "Compiling" ([#318](https://github.com/khawkins98/classic-vibe-mac/pull/318), [#329](https://github.com/khawkins98/classic-vibe-mac/pull/329)).
- README now leads with the vibe-coding pitch; ARCHITECTURE, HOW-IT-WORKS and PRD got a full refresh ([#306](https://github.com/khawkins98/classic-vibe-mac/pull/306), [#314](https://github.com/khawkins98/classic-vibe-mac/pull/314), [#315](https://github.com/khawkins98/classic-vibe-mac/pull/315)).

### Fixed

- Malformed `ALRT` resources in wordpad / notepad / mdpad ([#297](https://github.com/khawkins98/classic-vibe-mac/pull/297)).
- Stale state when the build progress window is reused ([#298](https://github.com/khawkins98/classic-vibe-mac/pull/298)).

## 2026-05-17: Glypha III, legacy retirement and pipeline consolidation

### Added

- Glypha III runs in the browser, built from source with its full upstream
  resource fork. This is the first real period app on the shelf
  ([#255](https://github.com/khawkins98/classic-vibe-mac/pull/255), [#288](https://github.com/khawkins98/classic-vibe-mac/pull/288), epic [#256](https://github.com/khawkins98/classic-vibe-mac/issues/256)).
- Precompiled resource-fork merging (MacBinary extractor and fork merger) for vendored apps ([#284](https://github.com/khawkins98/classic-vibe-mac/pull/284)–[#286](https://github.com/khawkins98/classic-vibe-mac/pull/286)).
- A Debug Console tab and a `cvm_log.h` system header, so any project can log to the host ([#261](https://github.com/khawkins98/classic-vibe-mac/pull/261), [#263](https://github.com/khawkins98/classic-vibe-mac/pull/263), [#330](https://github.com/khawkins98/classic-vibe-mac/pull/330)).
- Tooling and docs for debugging and vendoring period Mac apps ([#294](https://github.com/khawkins98/classic-vibe-mac/pull/294), [#295](https://github.com/khawkins98/classic-vibe-mac/pull/295)).

### Changed

- The Mac canvas now boots on demand instead of at page load ([#279](https://github.com/khawkins98/classic-vibe-mac/pull/279)).
- Compile paths (Build, Show Assembly) share one pipeline runner and one sysroot helper ([#268](https://github.com/khawkins98/classic-vibe-mac/pull/268)–[#270](https://github.com/khawkins98/classic-vibe-mac/pull/270), [#273](https://github.com/khawkins98/classic-vibe-mac/pull/273), closes [#271](https://github.com/khawkins98/classic-vibe-mac/issues/271)).
- Relicensed as GPL-3.0-or-later ([#281](https://github.com/khawkins98/classic-vibe-mac/pull/281)).

### Fixed

- `wasm-rez` no longer crashes on Glypha-sized input (8 MB stack) ([#287](https://github.com/khawkins98/classic-vibe-mac/pull/287)).

### Removed

- Legacy demo apps (Reader, MacWeather, Hello Mac, Pixel Pad, Markdown Viewer)
  and the old precompiled "Path C" build path ([#277](https://github.com/khawkins98/classic-vibe-mac/pull/277), [#278](https://github.com/khawkins98/classic-vibe-mac/pull/278), epic [#276](https://github.com/khawkins98/classic-vibe-mac/issues/276)).

## 2026-05-16: Sample shelf, Platinum chrome and Toolbox Reference

### Added

- The sample shelf grew to over 20 in-browser-compilable apps, ordered by
  Toolbox surface area: TextEdit, notepad, calculator, scribble, scroll
  windows, patterns, bounce, dialogs, sound, color, sticky note, clock,
  word processor, multi-window, cursors, file I/O, GWorlds, Arkanoid and an
  icon gallery ([#129](https://github.com/khawkins98/classic-vibe-mac/pull/129)–[#252](https://github.com/khawkins98/classic-vibe-mac/pull/252)).
- A real Mac OS menu bar with keyboard shortcuts, arrow-key and type-ahead navigation, and Recent Projects ([#124](https://github.com/khawkins98/classic-vibe-mac/pull/124)–[#142](https://github.com/khawkins98/classic-vibe-mac/pull/142)).
- Editor: syntax highlighting, Find/Replace, and a Toolbox API reference with 150+ entries, available as hover tooltips or a pinned window via ⌘-click ([#169](https://github.com/khawkins98/classic-vibe-mac/pull/169), [#203](https://github.com/khawkins98/classic-vibe-mac/pull/203)–[#210](https://github.com/khawkins98/classic-vibe-mac/pull/210)).
- Build: clickable compiler diagnostics, an artefact cache that skips unchanged sources, a Reset button, build stats, and a Mac OS 8 "File Copy"-style progress window ([#162](https://github.com/khawkins98/classic-vibe-mac/pull/162)–[#164](https://github.com/khawkins98/classic-vibe-mac/pull/164), [#171](https://github.com/khawkins98/classic-vibe-mac/pull/171), [#259](https://github.com/khawkins98/classic-vibe-mac/pull/259)).
- A toolchain backend abstraction and a CI job that compile-audits every sample ([#212](https://github.com/khawkins98/classic-vibe-mac/pull/212), [#213](https://github.com/khawkins98/classic-vibe-mac/pull/213)).
- Hot-loaded apps mount as a per-project floppy with its own icon ([#241](https://github.com/khawkins98/classic-vibe-mac/pull/241), [#247](https://github.com/khawkins98/classic-vibe-mac/pull/247)).

### Changed

- A Mac OS 8 Platinum accuracy pass covering scrollbars, title bars, toolbar icons, tabs, popup menus and density ([#166](https://github.com/khawkins98/classic-vibe-mac/pull/166), [#174](https://github.com/khawkins98/classic-vibe-mac/pull/174), [#229](https://github.com/khawkins98/classic-vibe-mac/issues/229)).
- Slimmer playground chrome; legacy below-the-fold sections removed ([#223](https://github.com/khawkins98/classic-vibe-mac/pull/223), [#226](https://github.com/khawkins98/classic-vibe-mac/pull/226)).

### Removed

- Boot-disk cruft (Backdrop, Aladdin, StuffIt Lite alias) and Finder auto-open windows ([#239](https://github.com/khawkins98/classic-vibe-mac/pull/239)–[#248](https://github.com/khawkins98/classic-vibe-mac/pull/248)).

## 2026-05-15: In-browser C compilation and the IDE

### Added

- **C compiles in the browser.** cc1, as, ld and Elf2Mac run as wasm to
  produce a MacBinary that boots in the emulator ([#80](https://github.com/khawkins98/classic-vibe-mac/pull/80)–[#97](https://github.com/khawkins98/classic-vibe-mac/pull/97)).
- Show Assembly panel (C to m68k) ([#80](https://github.com/khawkins98/classic-vibe-mac/pull/80), [#81](https://github.com/khawkins98/classic-vibe-mac/pull/81)).
- Multi-file C, mixed C + Rez builds, an optimization-level toggle, and Wasm Snake, the first playable game (epic [#100](https://github.com/khawkins98/classic-vibe-mac/issues/100): [#113](https://github.com/khawkins98/classic-vibe-mac/pull/113)–[#116](https://github.com/khawkins98/classic-vibe-mac/pull/116)).
- A Mac OS 8 IDE layout built from WinBox windows: startup project picker, Output panel, `.zip` import, Help palette and About box (epic [#104](https://github.com/khawkins98/classic-vibe-mac/issues/104): [#106](https://github.com/khawkins98/classic-vibe-mac/pull/106)–[#128](https://github.com/khawkins98/classic-vibe-mac/pull/128)).

### Fixed

- A string of linker and runtime fixes (re-entrant tools, crt link order,
  multi-segment script, SIZE resource, `--emit-relocs`) that got the compiled
  apps to actually run ([#84](https://github.com/khawkins98/classic-vibe-mac/pull/84)–[#97](https://github.com/khawkins98/classic-vibe-mac/pull/97)).

### Removed

- Legacy splice-path projects and prebuilt bisect-probe demos ([#79](https://github.com/khawkins98/classic-vibe-mac/pull/79), [#117](https://github.com/khawkins98/classic-vibe-mac/pull/117), [#120](https://github.com/khawkins98/classic-vibe-mac/pull/120)).

## 2026-05-10 to 2026-05-14: wasm-retro-cc integration

### Added

- Integrated the [wasm-retro-cc](https://github.com/khawkins98/wasm-retro-cc)
  toolchain, with prebuilt probe demos used to bisect Toolbox boot issues and the first
  Retro68 GCC-built demo ([#62](https://github.com/khawkins98/classic-vibe-mac/pull/62)–[#78](https://github.com/khawkins98/classic-vibe-mac/pull/78)).

## 2026-05-07 to 2026-05-09: Initial scaffold

### Added

- Project scaffold: BasiliskII in the browser booting System 7.5.5 with
  period chrome, a CI-built boot disk, and GitHub Pages deploy.
- Demo apps (Minesweeper, then Reader, MacWeather, Hello Mac, Pixel Pad,
  Markdown Viewer; all retired on 2026-05-17).
- Playground phases 1 to 3: an editor with IndexedDB storage, in-browser WASM-Rez, and an
  in-browser HFS patcher so Build & Run reboots the Mac with the new app.
- Emulator audio through Web Audio, pause-on-hidden-tab, and an AppleTalk WebSocket relay.
- Two-pane IDE layout, a file tab bar and a first-run Build & Run explainer ([#22](https://github.com/khawkins98/classic-vibe-mac/pull/22), [#45](https://github.com/khawkins98/classic-vibe-mac/issues/45), [#46](https://github.com/khawkins98/classic-vibe-mac/issues/46)).

### Fixed

- Emulator bombs on launch (Quadra 650 model ID) and mouse/keyboard input not
  reaching BasiliskII.
