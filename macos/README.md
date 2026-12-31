# ThreeRT for macOS

The Mac client: a SwiftUI library of GitHub projects (and Meshy Land titles, when Settings shows them), and a player that runs them on the
Android client's native page ([android/native](../android/native)) through its C interface
([ios/Shell/threert.h](../ios/Shell/threert.h)). The page is JavaScriptCore with WebGPU on Metal. Where Metal offers
ray queries (Apple silicon; in hardware from M3), `"hybrid"` projects get ThreeRT's ray-traced shadows, reflections
and indirect light. The HUD of a title is a WKWebView over the game, as the Android client's WebView.

- **Library.** EdinburghRT as the featured project, and any GitHub project added by link
  (`threert://github.com/owner/repo`) or with **Add from GitHub** ([docs/PROJECTS.md](../docs/PROJECTS.md)). The
  Meshy Land titles that the Android catalog checked (`android/catalog`, with their module plans) show only when
  **Settings › Meshy Land games** is on (off by default).
- **Player.** 960 × 540 stage scaled to the window, keyboard and mouse with pointer lock (click to look, Esc to
  release), game controllers for Meshy Land titles, Restart (⌘R), Back (⌘[).
- **Ray tracing.** [docs/RAY-TRACING-SWITCH.md](../docs/RAY-TRACING-SWITCH.md), in
  [RayTracing.swift](ThreeRT/RayTracing.swift) (shared with iPhone): **Settings › Graphics › Ray tracing** with this
  GPU's capability line, and while a hybrid project plays a pill at the bar's right end (`RT On` / `RT Off` /
  `Raster` ⓘ / locked on; ⌘T and Game › Turn Ray Tracing Off; hover explains it), its lamp breathing until the
  switched frame is on screen, then a notice over the picture. A project that fails raster on this GPU opens traced
  with its switch locked on (`rasterBroken`, cleared by a new build).
- **Downloads.** Meshy Land titles stream from meshy.land through a 2 GiB cache; packages download once into a
  content-addressed store (`~/Library/Application Support/ThreeRT`), checked against their SHA-256, and update when
  their `files.json` changes. A package's size is what it moves and what it keeps: a HEAD per file with the encodings
  the app accepts gives each file's compressed length (EdinburghRT: ≈206 MB download, 643 MB on disk), and the install
  bar counts those bytes. A file served without a length (compressed on the fly) counts at its full size and the size
  shows as "≈".
- **Loading.** The title's poster with what it is doing: reading the package (bytes of the total), then building
  (shader compiles and, for hybrid projects, ray tracing structures: EdinburghRT's first frame takes 5–6 s on an M3
  Max), until the first frame.
- **Updates.** Sparkle 2 from `https://threert.dev/releases/appcast.xml`, as since 0.3.0.

## Build

Needs Xcode 16+, [xcodegen](https://github.com/yonaskolb/XcodeGen), Rust with the `aarch64-apple-darwin` target,
and `npm ci` in the repository and in `android/`.

```sh
node macos/build.ts --version 0.6.0     # build/ThreeRT.app
open macos/build/ThreeRT.app
```

The script bundles the page's JavaScript (`android/build.ts --js-only`, plus `three-hybrid.js`), builds
`android/native` as a static library (`THREERT_MAC_TARGET_DIR` sets its cargo target folder), makes the icon,
generates the Xcode project from `project.yml` and builds it. After a Swift-only change, rebuild with

```sh
cd macos && xcodebuild -project ThreeRT.xcodeproj -scheme ThreeRT -configuration Release \
  -derivedDataPath build/dd -destination platform=macOS,arch=arm64 THREERT_VERSION=0.6.0 THREERT_BUILD=0.6.0 build
```

## Test without anyone at the Mac

[Hooks.swift](ThreeRT/Hooks.swift) reads these at launch:

| Variable | |
| --- | --- |
| `THREERT_OPEN` | A title (`lockdown`) or a project (`github.com/threert/EdinburghRT`, downloaded if needed) |
| `THREERT_DRIVE` | `[[ms, event], …]` from the first frame: page events (`key`, `touch`, `motion`, `pointerLock`, …), `{"type":"rayTracing","enabled":false}` (the switch), `{"type":"back"}`, `{"type":"open","id":"…"}`, `{"type":"settings"}`, `{"type":"click","x":…,"y":…,"window":"…"}` (a click in window points, negative from the right), `{"type":"fail","message":"…"}` (the page fails, as for the lock), `{"type":"report","enabled":…,"available":…,"reason":"hardware"}` (a ray tracing report as the page's), `{"type":"compatibilityReport"}` (opens the [compatibility report](../docs/DIAGNOSTICS.md); `"shown":false` closes it) |
| `THREERT_STATE` | A JSON file written every second: screen, stage, presented, drawn, failure, ray tracing (`ray`: the switch's case, `rayNotice`, `rayReason`, `gpu`), window numbers by title, package sizes, bytes over the network, the compatibility report (`report`) |
| `THREERT_RAY_STATE` | Holds the switch in one case for screenshots: `on`, `off`, `switching-on`, `switching-off`, `no-hardware`, `locked-on`, `waiting-on`, `waiting-off`, with `+notice` or `+explainer` |
| `THREERT_QUIT` | Quit this many seconds after the first frame |
| `THREERT_DIAGNOSTIC=1` | Frame counts, frame rate and time per frame in the log |
| `THREERT_NO_UPDATES=1` | No Sparkle checks |
| `THREERT_DATA` | A folder for the app's files and caches instead of the user's (a fresh install); settings changed during the run aren't saved |

Settings can be set for one run without saving them: `open -n … --args -rayTracing NO -meshyLand YES`. Keys for
the app (⌘T) need a real keystroke (System Events) with the app in front: a test hook can't validate SwiftUI's menus.

Launch with `open -n macos/build/ThreeRT.app --env …` rather than from an agent's shell: a child of a background
shell runs at background priority, with throttled I/O and GPU time. Capture the window with
`screencapture -x -l<window number from THREERT_STATE>`.

## Preview a trusted local package

Build the client first. For local development use a copy of the project with a package URL under
a reserved host such as `https://studio.invalid/demo/`. Build its package, then run the following
from the repository root. The final entry key is optional.

```sh
node macos/preview.ts /project /package studio/album /tmp/album-preview exhibition/evening
```

The preview checks the local package index against the project, verifies each startup file, and creates
a private library in an empty folder. Reuse that folder for subsequent updates to the same test project.
The helper runs the local client directly. Only optional digest-named `.bin` and `.json` resources in
the package directory are served on a temporary loopback port. Closing the client stops the server.
The helper does not install a URL handler or publish anything. Use trusted local builds only. The
package index identifies the bytes to test and cannot establish who authored them.

## Release

```sh
node macos/build.ts --release --version 0.6.0 --notes "…" --site <main checkout>/site
```

Signs with the Developer ID (hardened runtime; `allow-jit` for JavaScriptCore), notarizes and staples the app and
`ThreeRT-<version>-macos-arm64.dmg`, and writes the disk image, `appcast.xml` (EdDSA signature from the login
keychain, account `threert`) and the macOS entry of `latest.json` into `<site>/releases`. Notarization uses
`THREERT_ASC_KEY` / `THREERT_ASC_KEY_ID` / `THREERT_ASC_ISSUER` when set, else the keychain profile `THREERT_NOTARY`.
Then deploy the site (`bun site/tools/deploy.ts`); it refuses a disk image that is not notarized.
