# ThreeRT for iPhone

The iPhone and iPad client: the same library and player as [ThreeRT for macOS](../macos/README.md), with a phone's
screens. Games run on the Android client's native page ([android/native](../android/native)), linked as a static
library through its C interface ([ios/Shell/threert.h](../ios/Shell/threert.h)): JavaScriptCore with WebGPU on Metal.
Where the GPU has ray queries (iPhone 15 Pro, iPhone 16 and later; iPads from M3), `"hybrid"` projects get ThreeRT's
ray-traced shadows, reflections and indirect light. The HUD of a title is a WKWebView over the game.

- **Library.** EdinburghRT as the featured project, and GitHub projects added by link
  (`threert://github.com/owner/repo`) or with **+** ([docs/PROJECTS.md](../docs/PROJECTS.md)); the Meshy Land titles
  of the Android catalog when **Settings › Meshy Land games** is on (off by default). The library, project files,
  preferences and loading card are shared code with the Mac app (`macos/ThreeRT/{AppState,Hooks,Launch,Library,
  Loading,Preferences,Resources,Theme}.swift`); the screens are in [ThreeRT/](ThreeRT).
- **Player.** Sideways, full screen, 960 × 540 stage scaled to fit. Input follows [android/INPUT.md](../android/INPUT.md):
  the phone reports `input.touch`, and a connected controller adds `input.buttons` and both sticks
  ([Controls.swift](../macos/ThreeRT/Controls.swift)). A title plays in a scheme it declares for what the phone has, and
  shows that scheme's controls itself: in touch mode the page is told the pointer is coarse and draws its own touch
  controls. Touches reach the page as pointer events (one id per finger). The app draws no controls for a title; one
  the phone cannot play is dimmed in the library with its badge ("Needs controller"). With a controller connected,
  **Settings › Controls** picks Controller (the default) or Touch. The round button at the top is Back.
- **Ray tracing.** [docs/RAY-TRACING-SWITCH.md](../docs/RAY-TRACING-SWITCH.md), from
  [RayTracing.swift](../macos/ThreeRT/RayTracing.swift) (shared with the Mac): **Settings › Graphics › Ray tracing**
  with this GPU's capability line, and for a hybrid project a pill (`RT On` / `RT Off` / `Raster` ⓘ / locked on) in the
  side bar beside the picture, or at the top-right corner when there is no bar. A tap toggles it (44 pt target),
  a long press shows the explainer, and a notice says when the switched frame is on screen.
- **Downloads.** As on the Mac: Meshy Land titles through a cache, packages once into a content-addressed store,
  updated when their `files.json` changes, sized by what they move and keep (EdinburghRT ≈206 MB download, 643 MB
  on the phone). Settings shows the size and clears it. Until the first frame the player shows the title's poster and
  what it is doing (reading the package, then building shaders and ray tracing structures).

## Build

Needs Xcode 16+, [xcodegen](https://github.com/yonaskolb/XcodeGen), Rust with the `aarch64-apple-ios` and
`aarch64-apple-ios-sim` targets, and `npm ci` in the repository and in `android/`.

```sh
node iphone/build.ts --run                        # simulator: build/ThreeRT-sim.app, installed and opened
node iphone/build.ts --device --install           # signed, installed on the connected iPhone (--launch opens it)
```

The script bundles the page's JavaScript (`android/build.ts --js-only`, plus `three-hybrid.js`), builds
`android/native` as a static library (`THREERT_IOS_TARGET_DIR` sets its cargo target folder), makes the asset catalog
(icon from [brand/](../brand/README.md), launch colour), generates the Xcode project from [project.yml](project.yml) and
builds it. `--skip-js` and `--skip-cargo` reuse the last page and library.

Signing is automatic for `THREERT_TEAM` (default `9FDAZCRAN3`) and `THREERT_BUNDLE_ID` (default `dev.threert.ios`,
the TestFlight app). With `THREERT_ASC_KEY`, `THREERT_ASC_KEY_ID` and `THREERT_ASC_ISSUER` (an App Store Connect
API key with the Admin role) xcodebuild registers the device and makes the profile itself. A personal team needs a
bundle id of its own.

The simulator shows the library and the player's controls, but Metal there has no indirect command buffers, so the
games themselves only run on a device.

## One game as its own app

A game with a page ([cli/README.md](../cli/README.md#what-the-game-can-use)) or ray tracing (`"renderer": "hybrid"` in
`threert.json`) becomes an app that anybody can publish under their own name: its icon, its id, its package inside. A tap opens
the game itself. There is no library. The game reaches the network by itself ([cli/README.md](../cli/README.md#network)).

```sh
threert init my-game --template raytraced        # templates/raytraced: a room, a lamp, touch
cd my-game
threert run ios --team <your Apple team's id>    # built, installed and opened on the connected iPhone
threert build ios --team … --archive             # build/iphone/<Name>.xcarchive
```

Without ray tracing the app is for the simulator, and with `--iphone` for the device:

```sh
threert dev ios                                  # from a dev server on this Mac, in the simulator
threert run ios                                  # the app itself, in the simulator
threert run ios --iphone --team …
```

The archive opens in Xcode's Organizer: **Distribute App** sends it to TestFlight and the App Store with your account.
It is a usual Xcode project (`.threert/iphone/<Name>.xcodeproj`, made anew by each build), for Instruments and the debugger.

- **Machine code.** iOS lets no app make machine code, and an iPhone's JavaScriptCore only interprets scripts. The build
  therefore compiles the player's scripts and the game's ahead of time with [tsn](../tools/tsn/build.ts) 0.7.0, which it
  fetches once. So a change to a script is a new build and, for players, a new version of the app. `--interpreted` leaves the
  compiler out, for a look at a game that does not compile: several times slower.
- **WebAssembly** (a physics engine, a decoder) is compiled with the scripts, so the build needs every module that the game
  loads. The game does not name them: play it once in the simulator (`threert run ios` or `threert dev ios`), as far as it
  loads all of them. Each one it loads is kept in `threert-wasm/` in the project. Commit that folder: every build for a
  device takes the modules from it. After an update of such a library delete it and play again. A module that the build did
  not have is a `CompileError` that says so. There is no SIMD, threads or exceptions in them. The simulator says no to SIMD
  as well, and a library that has a second version without it loads that.
- **A ray traced game** does not run in the simulator. Play its desktop build on the Mac instead, with
  `THREERT_WASM=<project>/threert-wasm JSC_useWasmSIMD=0` in the environment.
- **What the compiled game cannot do:** `eval` and `new Function`, `Worker` (so no three.js loader for DRACO or KTX2), PocketJS
  interfaces, and running twice in a process. After a failure the app asks to be opened again.
- **Files.** The asset folder is in the app and is read from there. What only a stronger device
  reads stays out: `"needs": { "scene/whole*.bin": { "watts": 20 } }` in `threert.json`.
- **Ray tracing** needs an iPhone 15 Pro, an iPhone 16 or later, or an iPad with M3 or later. Elsewhere three.js draws the
  game without it. The app shows no switch: a game that wants one sets `renderer.rayTracing.enabled`, and the app keeps the
  choice. Try a phone without ray queries with `THREERT_HWRT=0` in the environment.
- **The page's own scripts**, where the page is the `entry`, are compiled as well ([classic.ts](../tools/tsn/classic.ts)). Like a
  module's, their code is strict, and a name that nobody has declared reads as `undefined`.
- **In the simulator** JavaScriptCore has its compiler, so the scripts are not compiled ahead of time. Its GPU has no ray
  queries and leaves out things that a real one draws: a ray traced game is for a device only. Try each game on an iPhone too.
- [game.ts](game.ts) builds it from [Game/](Game) and the player this client has too ([Page.swift](ThreeRT/Page.swift)).
  The log has `[page] compiled ahead of time: …` with the scripts' names. `node tools/tsn/test.ts` tests the backend
  ([runtime/crates/jsc](../runtime/crates/jsc/src/tsn_backend.rs)).

## Speed

- EdinburghRT, compiled, on an iPhone 17 Pro Max with every ray traced effect on: 30 fps at 810 lines, scaled up to 1080 by
  MetalFX. After some minutes the phone gets hot and mostly draws 584 lines, still at 30.
- The page's commands go to Metal on a thread of their own, and what the page has recorded goes to the GPU before the
  frame waits for its picture on the display.
- A phone has one budget of power for processor and GPU. A frame therefore begins on the small cores and moves to the big
  ones only for the part that would be late there ([webgpu/src/pace.rs](../webgpu/src/pace.rs)).
- iOS picks the clock of the GPU so that it is busy for about nine tenths of a frame. Its time per frame at 60 fps is
  thus always about 15 ms and says nothing about what is left. Compare two versions on a phone that has rested.
- After a minute or two of hard work iOS holds the big cores at a third of their clock. What a game needs then is few
  instructions per frame, not a fast GPU.
- The first run of a new build makes its Metal pipelines on the way, with a few stalls of half a second.

## Test hooks

[Hooks.swift](../macos/ThreeRT/Hooks.swift) reads `THREERT_OPEN`, `THREERT_DRIVE`, `THREERT_STATE`, `THREERT_QUIT`,
`THREERT_RAY_STATE` and `THREERT_DIAGNOSTIC`, as on the Mac (`{"type":"settings"}` opens Settings, `{"type":"compatibilityReport"}` the [compatibility report](../docs/DIAGNOSTICS.md)). Pass them with `SIMCTL_CHILD_THREERT_OPEN=lockdown xcrun simctl launch …` in
the simulator, or `xcrun devicectl device process launch --environment-variables '{"THREERT_OPEN":"lockdown"}' …` on a
device. On a phone someone is using, ask before launching anything: the app takes over the screen.

## TestFlight

```sh
node iphone/testflight.ts --version 0.6.0 [--notes "…"] [--public]
```

Archives the next build number (one past the highest App Store Connect has), exports and uploads it, waits for
processing, writes the notes as "What to Test", and adds the build to the internal group "ThreeRT team". `--public`
also adds it to the "Public" group (the public link on threert.dev's Download page) and submits it to Beta App Review
with the test information in the script. It needs the App Store Connect key above. `--reuse-archive` exports the
archive an earlier run of the same version and build left; `--build <n>` only distributes a build already uploaded.
