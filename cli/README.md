# Package a three.js game with threert

## Desktop WebGPURenderer

Build a source entry from the repository root with `node cli/threert.ts build --renderer hybrid --entry webgpu/sample/circuit-app.ts --quality medium --out out/hybrid-app`. On Windows, open `out/hybrid-app/threert-hybrid.exe` with its JS and DLL files in place. Launch it with `--shortcuts` to toggle tracing with F6, switch ray resolution with F7, cycle reflection paths with F8 and cycle sampling with F9. The default reflection path is `hardware`. Select `--reflection-mode screen-first` or `--reflection-mode hit-reuse` at build time or when launching the application. Both experimental paths require a ray-query device.

Use `--ray-sampling adaptive --reflection-samples 4` when building or launching to let the GPU choose how many samples to spend per receiver. The default is `sobol`, which always uses the configured counts. Adaptive sampling needs the built-in temporal filter. Check `stats.raySampling` for the effective path. Launch flags override bundled settings.

For a material audit, add `--analyze` to run the native app and inspect frame 1, `--analyze-frame 24` to inspect frame 24, or `--analyze-frames 180` to capture changes over the first 180 frames. Select just one option. The multi-frame report can isolate findings that have disappeared by the last frame. The output directory contains a self-contained `compatibility.html`, machine-readable `compatibility.json` and a `coverage.png` preview. The [Orbit 07 example](../webgpu/sample/material-lab.ts) exercises groups, alpha testing, a projected label, clearcoat and an animated probe. Run `node cli/threert.ts build webgpu/sample/material-lab.ts --renderer hybrid --out out/orbit --analyze-frame 24` to try it. [Tide Garden](../webgpu/sample/tide-garden.ts) exercises animated vertices, transparency and effects. See the [report values](../docs/HYBRID-REFERENCE.md) for what the findings mean.

[Spectral Bloom](../webgpu/sample/spectral-bloom.ts) combines a procedural TSL surface and vertex weave, a moving mask, colored glass and four local media. Run `node cli/threert.ts build webgpu/sample/spectral-bloom.ts --renderer hybrid --out out/bloom --quality medium --ray-sampling sobol --render-scale 1`. In the app, press 3 to inspect the reflected flower and 4 for a tour.

[Nightline 04](../webgpu/sample/nightline.ts) uses a stock `RenderPipeline` with `pass`, bloom, a second attachment and `await view.compileAsync(renderer)`. Build it with `node cli/threert.ts build webgpu/sample/nightline.ts --renderer hybrid --quality medium --reflection-samples 4 --ray-sampling sobol --render-scale 1 --out out/nightline --analyze-frames 4`. Use 1–3 for the cameras, 4 for the tour, N for normals, L for cabin lights, Space to pause and F6 to compare raster with hybrid lighting.

The first frame of a scene prepares all of its objects, in the picture or not. Await `renderer.compileAsync(scene, camera)` behind a loading screen to do most of that work ahead. Compare `firstUs`, tail frame times and synchronous node builds with `node tools/profile-hybrid-cpu.ts --app out/bloom --warmup 40 --frames 224`. See [what is prepared and when](../webgpu/HYBRID.md#objects-outside-the-picture).

For another project, use `--project ../my-game --entry src/main.ts --assets assets`. The default output is `.threert/desktop` inside the project. This adapter targets a single native canvas, direct WebGPURenderer draws, eligible post-processing views and either on-demand or continuous rendering. Run `npm run check:hybrid -- --app <output-directory> --window` from the repository to inspect the actual application and its fallbacks. See the [desktop guide](../webgpu/HYBRID.md) for prerequisites, optional reconstruction providers and the supported browser APIs.

For HTML controls on macOS and Windows, build [Knot studio](../webgpu/sample/dom-controls.ts) with `node cli/threert.ts build webgpu/sample/dom-controls.ts --renderer hybrid --html webgpu/sample/dom-controls.html --out out/knot`. The entry may also create the UI dynamically or import CSS. `--html` supplies initial markup. Put event listeners in your entry. Keep `hud.js` beside `runtime.js`. Windows requires the WebView2 Runtime for the [DOM overlay](../webgpu/HYBRID.md#desktop-dom-overlay).

## Android and iOS

The ThreeRT app on a handheld is a player: it subscribes to catalogs and opens the games they list. `threert` packages
**one** game as its own app instead. The app has the game's name, icon, id and version, and it opens straight into
the game with no library and no catalog. The game is ordinary three.js r188 code (WebGPU renderer, TSL) bundled
into one script. ThreeRT's native renderer and UI layer run it on Vulkan (Android) or Metal (iOS).

```sh
threert init star-hop          # a new project from templates/game
cd star-hop
threert dev android            # the game on a connected device, reloaded on every save
threert dev ios                # the same in the iOS Simulator
threert build android --release
threert build ios --release
```

A **ray traced** game starts from another template, and its iPhone app is ready to publish:

```sh
threert init night-train --template raytraced
cd night-train
threert run ios --team <your Apple team's id>      # on the connected iPhone
threert build ios --team … --archive               # for TestFlight and the App Store
```

[One game as its own app](../iphone/README.md#one-game-as-its-own-app) says what is in it.

## Set up

The CLI drives the native builds in this repository, so it runs from a ThreeRT checkout.

```sh
git clone https://github.com/meshy-dev/ThreeRT && cd ThreeRT
npm ci
npm install --global ./cli      # links `threert` onto PATH; or run node <checkout>/cli/threert.ts
threert doctor                 # what this machine has for each platform
```

- **Android:** the SDK, NDK, JDK 17, JavaScriptCore libraries, a signing key and the `aarch64-linux-android` Rust target, as in [android/SETUP.md](../android/SETUP.md). No Gradle or Android Studio. An arm64 device or emulator for `run` and `dev`.
- **iOS:** a Mac with Xcode and the `aarch64-apple-ios-sim` Rust target (`aarch64-apple-ios` for iPhones). See [ios/README.md](../ios/README.md). A game with a page needs [xcodegen](https://github.com/yonaskolb/XcodeGen) and an Apple developer team.
- **Node** 22.18 or newer runs the CLI's TypeScript directly. The repository uses Node 24.

## A project

```
star-hop/
  threert.json       name, id, version, entry, assets, icon, splash, resolution, input, rendererRequirements
  src/main.ts        the entry; imports are bundled into one script
  src/threert.d.ts   types for ThreeRT, the HUD hooks and __boot
  assets/            copied beside the script; fetched by relative URL
  icon.png           1024 px square
```

`threert.json` is the only configuration. Both platforms read the same validated copy.

| Field | |
| --- | --- |
| `name` | Shown under the icon, 1 to 30 characters |
| `id` | Android application id and iOS bundle identifier: lowercase reverse-DNS such as `com.example.starhop`. `dev.threert.*` is reserved. On the desktop it names the folder a player's saves are in: keep it when the game changes its name, or they start again. |
| `version`, `build` | Marketing version (`1.2.3`) and a whole build number that grows with every release (versionCode, CFBundleVersion) |
| `entry` | The module bundled into `game.js`, or the page of [a project of Vite](#a-project-of-vite), `index.html`. |
| `html` | The game's page: markup and styles around the canvas, as in a browser. ([docs/PROJECTS.md](../docs/PROJECTS.md)) |
| `assets` | A folder copied as-is. The game reads `assets/level.json` with `fetch("assets/level.json")`. |
| `icon` | A square PNG, 1024 px. Without one the app uses the ThreeRT mark. |
| `hosts`, `viewport`, `requires`, `enhances` | Which hosts it is for and what it needs of them: [docs/HOSTS.md](../docs/HOSTS.md). |
| `hud` | The file of its HUD, a page (`.html`) or components (`.tsx`), or a list of them: [docs/HUD.md](../docs/HUD.md). |
| `splash` | What shows from launch to the game's first frame. Without it, the ThreeRT mark turns on a dark screen. See [Splash](#splash). |
| `resolution` | Height of the image the game draws: 540, 720 (default), 900 or 1080. The shell scales it to the screen. |
| `renderer` | `"webgpu"` (default), or `"hybrid"` for ray tracing: downloadable projects, and apps of their own. |
| `needs` | What a device must have to read some files of `assets`: `{ "assets/whole*.bin": { "watts": 20 } }`, with the number of the game's quality plan ([docs/STATS.md](../docs/STATS.md)). An app for devices that never have it leaves the files out. Paths in the project, `*` within a name. |
| `rendererRequirements` | Optional features and preferences the runtime checks before starting the game. |
| `input` | How the game is played and what each way needs, as in [android/INPUT.md](../android/INPUT.md) |

`threert init` fills in the name and id from the folder name. Change them before the first release: the id is how
stores and devices tell apps apart.

### A project of Vite

A three.js game that Vite builds needs no other setup: name its page, and the app has what `vite build` makes of it.

```json
{ "entry": "index.html" }
```

`threert` runs the Vite that the project has installed, with its config and plugins, so aliases, `import.meta.glob`,
`import.meta.env`, `?raw`, imported styles and files and the public folder are as on the web. three.js alone is not taken
from the project: it comes with the app. A project is one of Vite when its `package.json` lists `vite` and it has a
`vite.config.*` or a `vite build` script.

- Install the project's packages first (`npm install`). Its config and plugins run as local code: build only projects you trust.
- It is always a production build into one script, also in `threert dev`, which builds again at every save and serves the
  public folder where it lies. After a change to the Vite config, start `threert dev` again.
- The page has to be in Vite's root folder. Its own scripts run before the game, as in a browser
  ([docs/PROJECTS.md](../docs/PROJECTS.md#a-project-of-vite)).
- With a script as `entry`, Vite builds that, and `html` or else Vite's `index.html` is the markup alone.

Android, iOS, the desktop and `threert package` build such a project. `threert build web` still takes a script, without the
project's Vite.

### Splash

From launch until the game draws its first frame, the app shows a splash. The default is the ThreeRT mark as it
plays at the end of [threert.dev](https://threert.dev): the path of light turns inside the triangle, leaving
afterimages, and a glint runs round it, on ThreeRT's dark. Nothing else is drawn, not even the game's name.

To use your own, give `splash` an object:

```json
"splash": { "image": "splash.png", "background": "#101418", "fit": "contain" }
```

| Field | |
| --- | --- |
| `image` | A PNG in the project, shown in place of the mark. Without it the splash is only the colour. |
| `background` | `#rrggbb` behind the image. Default black. It is also the window's colour from the moment the app opens: Android's launch screen (without its icon) and iOS's launch screen. |
| `fit` | `contain` (default) shows the whole image, letterboxed; `cover` fills the screen and crops. |

A splash that is only a colour lets the game's first frame be its splash: draw your own title card and fade it
out when you are ready. `"splash": "threert"` is the default spelled out.

iOS keeps a launch screen until the app is deleted. After changing `background`, delete the app from the device or
simulator to see the new colour at launch.

### Rendering requirements

For a game that depends on Meshlet, add `rendererRequirements` to `threert.json`.

```json
{ "rendererRequirements": { "requiredFeatures": ["meshlet"] } }
```

Use `--project` to build the desktop hybrid app from this manifest. The desktop app, mobile
shells and downloadable projects run a test draw before any game code runs. If the test
succeeds, the native renderer installs the verified pipeline on `init()` when the game
keeps the standard pipeline. Add `"hw-rt"` only when hardware ray queries are essential.

Keep `renderer` set to `"hybrid"` for projects that also supply `hybrid` settings.
Standalone builds also accept an object in `renderer` as shorthand for `rendererRequirements`.
See [device qualification and private distribution](../docs/GAME-DELIVERY.md) for the
build, catalog and download commands.

## Commands

| Command | |
| --- | --- |
| `threert init <dir> [--name N] [--id I] [--template game\|raytraced\|widget]` | A new project from [templates/game](../templates/game), a ray traced one from [templates/raytraced](../templates/raytraced), or a thing on the desktop from [templates/widget](../templates/widget) |
| `threert dev android\|ios` | Installs a development app once, then serves the game from this computer and relaunches it on every save |
| `threert run android\|ios\|macos` | Builds, installs and launches the standalone app |
| `threert build web` | `.threert/web`, a folder for any web server: the page, `game.js`, the assets and a HUD of components. `--out <dir>`, `--release` |
| `threert run web` | The same, and serves it on `127.0.0.1`. `--port <n>` (8642) |
| `threert build android\|ios\|macos` | `build/android/<Name>.apk`, `build/ios/<Name>.app` for the simulator (a ray traced game: `build/iphone/<Name>.app`, for a device), or `build/macos/<Name>.app`, a widget ([docs/WIDGETS.md](../docs/WIDGETS.md)) |
| `threert check [--host H]` | `threert.json`, and which hosts it fits ([docs/HOSTS.md](../docs/HOSTS.md)) |
| `threert bundle` | Only the script and files, staged in `.threert/bundle` |
| `threert package [--out D]` | The package ThreeRT for macOS, Windows and iPhone downloads to play the project from GitHub: `.threert/package` ([docs/PROJECTS.md](../docs/PROJECTS.md)) |
| `threert doctor` | Checks the tools for each platform |

Options: `--project <dir>` (default: the current folder), `--release`, `--device <adb serial | simulator UDID or name>`,
`--port <n>` for the dev server (default 8642), `--rebuild` to reinstall the development app.

### The dev loop

`threert dev` builds a development app with the game's own id, name, icon and input, and installs it. It rebuilds the
app only when `threert.json`, the icon, the splash image or the ThreeRT checkout changes. Then it serves `game.js`, the page and the asset folder
on `127.0.0.1` and starts the app pointed at that server. Saving a source file or the page rebuilds the script; saving an asset
needs no rebuild. Either one relaunches the game. A build error prints and keeps the running game.

- On Android the server is reached through `adb reverse`, so USB or wireless debugging is enough. Logs (`ThreeRT` tag,
  including the game's console) follow in the terminal.
- In the simulator the app reaches the Mac's loopback directly. The game's console follows in the terminal.

A release build ignores dev servers: it reads only the files inside the app.

### Release builds

`--release` minifies the script and builds the native code with the release profile.

- **Android:** `build/android/<Name>.apk`, arm64, signed with the key in `THREERT_ANDROID_KEY` / `THREERT_ANDROID_CERT`
  (a PKCS#8 key and PEM certificate). The default is the development key from [android/README.md](../android/README.md).
  Use your own key for anything you distribute: Android only updates an app signed with the same key.
- **iOS Simulator:** `build/ios/<Name>.app`, signed ad hoc.
- **iPhone and iPad, a game with a page or ray tracing:** `threert build ios --iphone --team <id>` writes `build/iphone/<Name>.app`,
  signed by Xcode, and `--archive` an `.xcarchive` to distribute from Xcode's Organizer. `--bundle-id <id>` builds it under
  another id, for a test beside the published app. Its scripts are compiled ahead of time, which some games cannot take yet.
  ([iphone/README.md](../iphone/README.md#one-game-as-its-own-app))
- **iPhone and iPad, a script alone:** `threert build ios --release --iphone --identity "Apple Development: …" --profile <file.mobileprovision>`
  writes `build/iphone/<Name>.app`. The profile must cover the app's id. Install it with
  `xcrun devicectl device install app --device <id> build/iphone/<Name>.app`. These apps have no archive for the App Store.

## ThreeRT for macOS, Windows and iPhone

The ThreeRT apps open three.js projects from GitHub: a repository with `threert.json` at its root and a published
package. `threert package` builds that package (`index.html`, one `game.js` module, the asset folder and
`files.json` with every file's SHA-256). Upload the folder to any `https` host, set `package` in `threert.json` to
its address, and the project opens from `threert://github.com/<owner>/<repo>`. `renderer: "hybrid"` turns on
ThreeRT's hardware ray tracing where the GPU has it. The fields and the publishing rules are in
[docs/PROJECTS.md](../docs/PROJECTS.md); [EdinburghRT](https://github.com/threert/EdinburghRT) is a complete example.

## What the game can use

The game runs in a JavaScriptCore realm, not a browser. It has:

- `THREE` and `TSL`: three.js r188 with its `WebGPURenderer`. Import `three`, `three/webgpu` or `three/tsl` as usual;
  the bundler maps them to the runtime's copy. Addons (`three/addons/...`) are bundled from the same release.
- `ThreeRT.createRenderer({ prefer: ["raster"], fallback: "throw" })`: the native renderer, a `WebGPURenderer`.
- The HUD hooks from `ThreeRT.extensions.get("pocket").hooks`: `panel`, `label`, `button` and `onInput`, on a 960 × 540
  logical screen ([android/examples/README.md](../android/examples/README.md)). A button bound to `"a"` is pressed by a
  tap or by the controller's A.
- `fetch` for the game's own files, `fetch` and `WebSocket` for the network ([below](#network)), `ImageBitmapLoader` /
  `createImageBitmap`, `localStorage`, `requestAnimationFrame`, timers, `TextDecoder` and `console`.
- `Worker`, as [in a browser](../webgpu/HYBRID.md#workers). Its script is a file of the asset folder or a blob, in one
  piece: the bundler makes none from `new URL("./solver.ts", import.meta.url)`. three.js's loaders for DRACO and KTX2 run
  with it. Put their decoders (`three/examples/jsm/libs`) into the asset folder and name the place with
  `setDecoderPath` or `setTranscoderPath`.
- `navigator.languages`: the user's, as the system has them. `crypto`: random values, `randomUUID()` and
  `subtle.digest()`; the other methods of `subtle` reject with `NotSupportedError`.
- `__boot.input.scheme`: `"touch"` or `"gamepad"`, how this device plays the game. Show touch controls only in touch
  mode; keep the controller and touches working in both. A packaged app has no settings page, so the mode follows
  the device: controller mode when it has a controller, touch mode otherwise. To try touch mode on a handheld, start
  a development build with `adb shell am start -S -n <id>/dev.threert.play.MainActivity --es capabilities input.touch`;
  in the simulator pass `-threertInput touch`.

**A game with a page** runs as its package does in the ThreeRT app, so it has what
[docs/PROJECTS.md](../docs/PROJECTS.md#what-the-page-runs-in) lists for a project: the browser-shaped DOM, HTML and CSS over the picture,
`<img>` and `TextureLoader`, DOM events, `navigator.getGamepads()`, and no HUD hooks. A game has one with `html`, a page in `hud`,
a page as its `entry`, a project of Vite or `renderer: "hybrid"`. Its app needs iOS 17.

Any other game is a script alone, without a DOM: `document.createElement("canvas")` makes an offscreen 2D canvas (useful for
`CanvasTexture`), and nothing else exists: no `<img>` (so no `TextureLoader`), CSS or HTML overlay. Its script may be up to
16 MiB, that of a page up to 32 MiB; put larger data in the asset folder.

### Network

A game has `fetch` and `WebSocket` as in a browser, with nothing to declare. Its own address, `https://app.threert.local`,
is what servers see as the `Origin`. Requests to that address read the files inside the app; all others go to the network.
While the game is in the background the system may stop it, and with it its sockets: when it comes back they are checked,
and one whose server has gone gets its `close`.

| | Android | iOS |
| --- | --- | --- |
| `https://`, `wss://` | any address | any address |
| `http://`, `ws://` | any address | the local network only, as Apple has it for every app |
| Certificates | judged by Android, as for any app | judged by iOS, as for any app |
| A proxy that the user has set | not used | used |
| `statusText` | as the server sent it | empty, as over HTTP/2 |
| The code of `close(code)` | reaches the server | is now and then missing there where something was sent or received just before |

On iOS the connections are the system's own (`NSURLSession`), so the app has no encryption of its own to declare to Apple. The
first time a game reaches for the local network iOS asks the player whether it may.

The template game shows each of these. The skill in
[.claude/skills/threert-game-shell](../.claude/skills/threert-game-shell/SKILL.md) walks through porting an existing
three.js game.

## How it works

`threert bundle` runs esbuild on the entry with three.js mapped onto the runtime's globals and writes `game.js`,
`app.json` (the shell's part of `threert.json`), the icon and the splash image in `threert-app/` and the asset folder.

- **Android** ([android/README.md](../android/README.md)): `node android/build.ts --app <staged>` builds the same APK
  as the ThreeRT player with the staged folder in `assets/app/` and a catalog of one game. The application id, label,
  version and icon are rewritten at link time. At launch the activity opens the game directly. The game's files are
  served at `https://app.threert.local/` from the APK, or from the dev server in a development build. Back opens the
  game menu (on a second screen when there is one) and its Quit button closes the app.
  A game with a page is staged as `threert package` writes it, with `app.json` and `threert-app/` beside
  `files.json`. Its files are stored in the APK uncompressed, and large ones are mapped from there instead of read into
  memory.
- **iOS** ([ios/README.md](../ios/README.md)): the native page in `android/native` is built as a static library for
  iOS and linked into a small UIKit shell. wgpu renders into a `CAMetalLayer`. The shell handles touches, game
  controllers, a hardware keyboard, the game's files and `localStorage`.
  A game with a page or ray tracing is its package in the player of ThreeRT for iPhone, without the library and, on a device,
  with its scripts as machine code ([iphone/README.md](../iphone/README.md#one-game-as-its-own-app)).
