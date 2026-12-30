---
name: threert-game-shell
description: Package one three.js game as a standalone Android app and iOS app on ThreeRT with the `threert` CLI — start from templates/game or port an existing three.js / WebGL game (imports, renderer, DOM UI, assets, input), configure threert.json (name, id, icon, splash, input), run the dev loop on a device or the iOS Simulator, verify, and make release builds. Use when someone wants their own three.js game as an APK or iOS app, asks for a "shell", "wrapper" or "template" for one game, or when changing cli/, ios/, templates/game, android/build.ts --app, Bundled*.java or android/native/src/ios.rs.
---

# Package a three.js game as an app

Read [cli/README.md](../../../cli/README.md) first: commands, `threert.json`, what a game can use, and how the shells
work. [ios/README.md](../../../ios/README.md) covers the iOS shell; [android/INPUT.md](../../../android/INPUT.md) the
`input` declaration. The template [templates/game](../../../templates/game) is a complete, small game that uses every
piece: copy its patterns.

**Ray traced games** (`"renderer": "hybrid"`) start from [templates/raytraced](../../../templates/raytraced): plain three.js with
a page's DOM, so most of the porting checklist below is not for them. Their iPhone app is described in
[iphone/README.md](../../../iphone/README.md#one-game-as-its-own-app). Run it on a real iPhone, never in the simulator.

**Games that have a page** keep it. For a project of Vite name the page as the entry (`"entry": "index.html"`), and
`threert` runs the project's own Vite: nothing in the game changes ([cli/README.md](../../../cli/README.md#a-project-of-vite)).
Otherwise name it beside the script (`"html": "game.html"`). Leave the DOM, CSS and event listeners as they are. What such a page can use is in [docs/PROJECTS.md](../../../docs/PROJECTS.md#what-the-page-runs-in). For
the checks on iOS see [iphone/README.md](../../../iphone/README.md#one-game-as-its-own-app): `threert dev ios` and `threert run ios`
play it in the simulator, and a real iPhone runs its scripts compiled ahead of time. For a game with WebAssembly (Rapier,
meshopt) play it in the simulator before each device build that follows a library update, and commit the
`threert-wasm/` folder that this fills.

The game runs in a JavaScriptCore realm with three.js r188 and ThreeRT's native renderer, not in a browser. Most of a
port without a page is removing what assumed one.

## Workflow

1. **Check the machine.** `threert doctor` (or `node cli/threert.ts doctor` without the global link). Fix every ✗
   before building. Android builds also need the SDK environment from android/SETUP.md in the shell.

2. **Start the project.** `threert init <dir> --name "Game Name" --id com.example.gamename`. For a port, keep the
   template's `threert.json`, `tsconfig.json`, `src/threert.d.ts` and `package.json`, and replace `src/` and
   `assets/` with the game's code and files. Set `entry` to the game's entry module.

3. **Port the code** (next section). Run `threert bundle` after each step: it fails fast on imports the runtime
   cannot satisfy, and `npx tsc --noEmit` catches API mismatches against r188 types.

4. **Declare input** in `threert.json`. What each way of playing *needs*, not what it would like: most games need
   `input.buttons` for a controller and `input.touch` for touch. Add `input.analog.left` only when a binding needs a
   stick and the D-pad cannot stand in. See android/INPUT.md and the threert-input-adaptation skill.

5. **Run the dev loop.** `threert dev android --device <serial>` on a handheld or phone, `threert dev ios` in the
   simulator. Save files and watch the game relaunch; read the console in the terminal. Fix until it plays.

6. **Verify** (below) on a real Android device and in the iOS Simulator, in both input modes.

7. **Release.** Set `version` and `build`, replace `icon.png`, choose the splash (keep the ThreeRT mark, or set
   `splash` to the game's own image and colour, or to only a colour when the game draws its own title card:
   cli/README.md#splash), then `threert build android --release` (with your own
   signing key in `THREERT_ANDROID_KEY` / `THREERT_ANDROID_CERT` for distribution) and
   `threert build ios --release` (add `--iphone --identity … --profile …` for a device).

## Porting checklist

- **Imports.** `three`, `three/webgpu` and `three/tsl` all map to the runtime's r188; addons import as
  `three/addons/…`. Any other `three/*` path fails the bundle. Drop a bundled copy of three.js from the game; never
  ship a second one. Other npm packages bundle normally from the project's `node_modules`.
- **Renderer.** Replace `new THREE.WebGLRenderer(...)` or `new WebGPURenderer(...)` with
  `await ThreeRT.createRenderer({ prefer: ["raster"], fallback: "throw" }, { antialias: false })`, then
  `renderer.setSize(innerWidth, innerHeight, false)`, `setPixelRatio`, and `await renderer.init()` before the first
  render. It is a `WebGPURenderer`: GLSL `ShaderMaterial` / `RawShaderMaterial` and `onBeforeCompile` do not work;
  rewrite them as TSL node materials. Standard materials, instancing, fog and lights work as in three.js.
- **No DOM** (without a page). Remove `appendChild`, CSS, HTML overlays and DOM event listeners. `document.createElement("canvas")`
  still returns an offscreen 2D canvas for canvas-drawn textures (check them on a device); every other element
  throws. Draw the HUD with `ThreeRT.extensions.get("pocket").hooks` (`panel`, `label`, `button`, `onInput`) on the
  960 × 540 logical screen. Labels and panels can `moveTo`; buttons take a controller key so a tap and the
  controller both press them.
- **Input.** Keyboard and mouse handlers become `onInput`: `button` events (`a b x y l1 r1 l2 r2 up down left right
  start select`), `axis` events (`lx ly rx ry`), and `touch` events in logical coordinates. Clear held keys on
  `suspend`. Read `__boot.input.scheme` to show touch controls only in touch mode; keep the controller working in
  both modes. `src/input.ts` in the template shows a D-pad + stick + on-screen stick combination.
- **Assets.** Put files in the asset folder and load them by relative URL: `fetch("assets/x.json")`,
  `new THREE.ImageBitmapLoader().loadAsync("assets/x.png")` (set `texture.flipY = false` for bitmaps), `GLTFLoader`
  with relative paths. `TextureLoader` and anything that creates an `<img>` will not load. Files imported from code
  (`import url from "./x.png"`) are copied and work too.
- **Network.** `fetch` and `WebSocket` reach any server, as in a browser. Use `https://` and `wss://`: iOS allows the
  plain ones only in the local network. A phone is often offline, so let the game run without its server, and copy
  remote assets into the asset folder.
- **Size.** `game.js` may be up to 16 MiB. Large data belongs in the asset folder.
- **Timing and saves.** Drive the loop with `requestAnimationFrame` and real elapsed time (clamp large steps after a
  pause). `localStorage` persists per app.
- **Sound.** Web Audio works as in a browser, `THREE.Audio` and `THREE.PositionalAudio` included
  ([docs/WEB-AUDIO.md](../../../docs/WEB-AUDIO.md)). `ThreeRT.capabilities.audio` lists what the host can do. There is no
  `<audio>` element: load sounds with `THREE.AudioLoader` or `decodeAudioData`.

## Verify

Prove each item with a screenshot or a log line, not by reading code.

- Android (handheld): the app starts into the game with its name and icon in the launcher; controller mode plays;
  touch mode (a development build started with `--es capabilities input.touch`, see cli/README.md) shows touch
  controls and plays by touch; Back opens the game menu and Quit closes the app; on a
  dual-screen device the menu is on the second screen with the game's name and version.
- iOS Simulator: `threert run ios` starts the game; with a controller connected to the Mac it is in controller mode; pass
  `-threertInput touch` and a `-threertDrive` script (ios/README.md) to check touch controls without a pointer.
  `xcrun simctl io <udid> screenshot out.png` captures it.
- Dev loop: an asset edit and a code edit each relaunch the game with the change; a syntax error prints and keeps
  the old game.
- Release builds start with no dev server and show the same game.
- The splash: the ThreeRT mark turning by default, or the game's `splash` image on its colour. A game that starts
  too fast to see it can be held for a check with a temporary `await new Promise(r => setTimeout(r, 4000))` at the
  top of its entry. iOS caches the launch screen per app id: delete the app before checking a new `background`.

On a dual-screen handheld, `adb exec-out screencap -p` needs `-d <display id>` (list them with
`adb shell dumpsys SurfaceFlinger --display-id`), and `adb shell input -d <display>` taps the second screen. Keep
injected input short on a device someone is holding, and leave other apps on it alone.

## Changing the shells

- CLI: `cli/` (Node, TypeScript run directly). `node --test cli/test/*.test.ts` and `npx tsc -p cli`.
- Android: `android/build.ts --app`, `Bundled.java` (URL → file rules, tested by `android/tests/BundledTest.java` via
  `bash android/tests/jvm.sh`), `BundledFiles.java`, and the `appMode` paths in `MainActivity.java`. The default
  library APK (`node android/build.ts`) must keep working: rebuild it and open a title after any change there.
- iOS: `ios/Shell/Shell.m`, `ios/build.ts` and `android/native/src/ios.rs`. `cargo check --target
  aarch64-apple-ios-sim --manifest-path android/native/Cargo.toml` catches Rust breakage without a full build. Build
  through `ios/build.ts`, never plain cargo for Android (it sets RUSTFLAGS the JSC crate needs).
