# classic-vibe-mac

**Vibe-code classic Macintosh apps in your browser.** Edit C in the
page, hit Build & Run, and your code is running on an emulated Mac OS 7
in seconds. Pair it with your favorite AI coding assistant and you
can write period-correct Macintosh software the way nobody could in
1995.

**[Open the playground →](https://khawkins98.github.io/classic-vibe-mac/)**

There is nothing to install. The compiler and the Mac both run in your
browser tab, and your code stays there unless you choose to share it.

![Live deployed page: a Mac OS 8 Platinum-styled IDE with a top menubar (Apple / File / Edit / View / Special / Windows / Help, with a "cv-mac <hash>" build stamp and clock on the right), and four draggable WinBox panes tiled across the viewport. Top-left: Project picker listing the wasm-* sample shelf. Centre-left: Playground with syntax-highlighted C source. Top-right: Macintosh pane — on first paint shows a "Welcome to Macintosh — Pick a project and Build & Run" placeholder; after Build & Run, the Mac boots into System 7.5.5 with the user's freshly-built app on a secondary disk on the desktop. Bottom-right: Output panel with Build log + Console tabs.](public/screenshot-deployed.png)

## Try it

1. Open <https://khawkins98.github.io/classic-vibe-mac/> in a current
   desktop browser and pick a sample. **Wasm Hello** is the smallest.
2. Click **Build & Run**. The first run downloads the compiler and boots
   the Mac, which takes about 15 seconds. Later runs take a second or two.
3. A disk named after your sample appears on the Mac's desktop.
   Double-click the disk, then double-click the app inside it.
4. Change something in the editor and click **Build & Run** again. The
   Mac restarts with your new version on the disk.

Your edits are saved in this browser and survive a reload. Clearing the
browser's site data deletes them, so use **Download** to keep a `.zip`
of anything you care about or want to send to someone.

To start an app of your own, choose **File → Duplicate as new project…**.
The [handbook](./docs/HANDBOOK.md) covers that, sharing, keyboard
shortcuts and the debug console. If something goes wrong, look it up in
[Troubleshooting](./docs/TROUBLESHOOTING.md).

## What's on the shelf

26 samples, rated from one star to six:

| Sample | What it shows |
| --- | --- |
| **Wasm Hello** ★ | One `DrawString`: a Mac app at its absolute minimum. |
| **Wasm Clock** ★★ | An analog clock face in pure QuickDraw. |
| **Wasm Files** ★★★ | Open and save files with the standard dialogs. |
| **Wasm Bounce** ★★★ | Flicker-free animation, the way it was done in 1989. |
| **Wasm Markdown** ★★★★ | A Markdown editor with live preview: modern format, classic chrome. |
| **Glypha III** ★★★★★★ | John Calhoun's 1992 arcade game, 6,600 lines, playable with sprite art and sound. |

The [sample guide](./src/app/README.md) lists all 26.

## How it works

The site is static files on GitHub Pages. When you click Build & Run,
the page compiles your C with [Retro68](https://github.com/autc04/Retro68)'s
toolchain built for WebAssembly, puts the app on a small virtual disk, and
restarts [Basilisk II](https://github.com/mihaip/infinite-mac), a 68k Mac
emulator also built for WebAssembly, with that disk attached.

One rule shapes the design: **everything runs in the visitor's browser,
with no backend, accounts or compile service.** The only exception is
optional AppleTalk networking between visitors, which you turn on with
`?zone=<name>` and which needs [a relay](./docs/NETWORKING.md).

The toolchain lives in a sibling repo,
[`wasm-retro-cc`](https://github.com/khawkins98/wasm-retro-cc), and can be
used without this project. It has
[its own demo](https://khawkins98.github.io/wasm-retro-cc/).

For more, take the [guided tour](./docs/HOW-IT-WORKS.md), then the
[architecture reference](./docs/ARCHITECTURE.md).

## Run it locally

You need Node 24 or later, npm and Git. Preparing the Mac's startup disk
also takes Python 3 and `hfsutils` (`brew install hfsutils`, or
`apt-get install hfsutils` on Debian and Ubuntu).

```sh
git clone https://github.com/khawkins98/classic-vibe-mac.git
cd classic-vibe-mac
npm install
npm run fetch:emulator      # Basilisk II and the Quadra 650 ROM
NO_STARTUP_ITEMS=1 bash scripts/build-boot-disk.sh "" \
  src/web/public/system755-vibe.dsk     # downloads System 7.5.5, ~24 MB
npm run dev                 # http://localhost:5173
```

You can skip `hfsutils` and the disk step if you only want to work on the
page. The editor and **Build** still work, but the Mac won't start.

[Development](./docs/DEVELOPMENT.md) covers the day-to-day loops, checks and
common tasks.

## Publish your own app

Fork the repo to put your app on your own GitHub Pages site, with the
playground around it:

1. Fork this repository, or click **Use this template** on GitHub. In your
   copy, open **Settings → Pages** and set the source to **GitHub Actions**.
   On a fork, also turn workflows on in the **Actions** tab.
2. Follow [Adding a sample](./src/app/README.md#adding-a-sample) to add your
   source under `src/app/wasm-<name>/`, register it and check it compiles.
3. Push to `main`. GitHub Actions builds and publishes the site, and your
   app appears in the project list.

## Find your way around

| I want to… | Read |
| --- | --- |
| Use the playground | [Handbook](./docs/HANDBOOK.md) |
| Fix something that isn't working | [Troubleshooting](./docs/TROUBLESHOOTING.md) |
| Contribute a change | [Contributing](./CONTRIBUTING.md) |
| Set up and work on the code | [Development](./docs/DEVELOPMENT.md) |
| Add a sample | [Sample guide](./src/app/README.md) |
| Bring over an old third-party Mac app | [Vendoring a Mac app](./docs/VENDORING-A-MAC-APP.md) and [debugging one](./docs/DEBUGGING-VENDORED-APPS.md) |
| Understand the design | [How it works](./docs/HOW-IT-WORKS.md), then [Architecture](./docs/ARCHITECTURE.md) |
| Know why it's built this way, or propose something big | [Playground design](./docs/PLAYGROUND.md) and [review process](./docs/AGENT-PROCESS.md) |
| Debug something strange | [Learnings](./LEARNINGS.md) |
| See what changed | [Changelog](./CHANGELOG.md) |

## Credits

Built on the work of others who did the heavy lifting:

- **[Retro68](https://github.com/autc04/Retro68)** by Wolfgang
  Thaller and contributors — the cross-compiler that makes 68k
  Mac binaries from modern source. Mixed licensing reflecting its
  GCC / binutils heritage (GPL-2.0+ and GPL-3.0+); the
  cc1 / as / ld / Elf2Mac binaries cv-mac vendors via
  [wasm-retro-cc](https://github.com/khawkins98/wasm-retro-cc)
  redistribute GPL-licensed code. See NOTICE for the chain.
- **[Infinite Mac](https://github.com/mihaip/infinite-mac)** by
  Mihai Parparita — Basilisk II and SheepShaver compiled to
  WebAssembly, plus the chunked disk-fetch infrastructure we lean
  on. Apache-2.0 (with the underlying BasiliskII core itself
  GPL-2.0; see NOTICE).
- **Basilisk II** by Christian Bauer and the open-source
  community — the 68k Mac emulator that all of this rides on.
  GPL-2.0.
- **System 7.5.5** by Apple Computer. Apple once offered it as a free
  download; [NOTICE](./NOTICE) explains the basis for including it.
- **CodeMirror 6** for the editor surface. MIT.
- **JSZip** for in-browser zip generation. MIT/GPL dual-licensed.
- **Susan Kare**, in spirit, for the icons that taught the world
  what computers were allowed to look like.

## License

**GPL-3.0-or-later** for our code. See [LICENSE](./LICENSE) and
[NOTICE](./NOTICE) for the full attribution stack, including:
BasiliskII (GPL-2.0+), Infinite Mac (Apache-2.0), Retro68
(GPL-2.0+ / GPL-3.0+ for its GCC / binutils-derived parts),
System 7.5.5 (Apple). When
the emulator core ships next to a deploy, its own LICENSE and
NOTICE files travel with it.

> **A note on what GPLv3 does and doesn't cover.** This project —
> the emulator wrapper, the IDE, the build infrastructure — is
> GPL-3.0-or-later. If you fork or modify *this project*, your
> fork is GPLv3-bound. **However**, classic Mac apps you write
> *using* the playground and compile with the bundled toolchain
> are entirely your own work. The compiler's license governs the
> compiler, not its output — the same way a code editor's license
> doesn't apply to what you type into it. License your own apps
> however you want.
