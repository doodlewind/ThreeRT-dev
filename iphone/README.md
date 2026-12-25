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
