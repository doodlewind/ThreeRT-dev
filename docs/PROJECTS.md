# Open a GitHub project in ThreeRT

ThreeRT for macOS, Windows, iPhone and Android plays three.js projects straight from GitHub. A repository qualifies when its root
has a `threert.json` that names a published **package**: the built page, ready to download. The app reads the
manifest, downloads the package once, checks every file against its SHA-256 and plays it on the native renderer,
with hardware ray tracing for projects that ask for it. [EdinburghRT](https://github.com/threert/EdinburghRT) is
the reference project.

```
threert://github.com/<owner>/<repo>
```

Open that link (or paste the repository address into **Add from GitHub** in the app) to add a project. A web page can
offer the same link as an "Open in ThreeRT" button next to its browser version.

## threert.json

The same file configures [`threert` app builds](../cli/README.md). The fields the clients read:

| Field | |
| --- | --- |
| `name`, `id`, `version`, `build` | As for any `threert` project. `version` is shown in the library. A player's saves (`localStorage`) are kept by the repository, whatever the version. |
| `description` | One or two sentences for the library card, up to 400 characters. |
| `entry` | The game's TypeScript or JavaScript entry, or the page of [a project of Vite](#a-project-of-vite), without `html`. |
| `root` | The folder the page is served from, relative to the repository. Default: the repository root. `fetch("/scene/a.bin")` in the game reads `<root>/scene/a.bin`. |
| `html` | The page's markup and styles: a canvas host, a HUD, key hints. Optional; the default is an empty black page. |
| `hud` | The file of the game's HUD: a page (`.html`) or components (`.tsx`). A list has several, the first the host can draw runs. Without it, `html` is the HUD. [HUD.md](HUD.md) |
| `assets` | The folder the game loads at run time. It must be inside `root`. |
| `renderer` | `"webgpu"` (default): three.js `WebGPURenderer` on the native renderer. `"hybrid"`: the same renderer with ThreeRT's hardware ray-traced shadows, reflections and indirect light where the GPU has ray queries, and raster elsewhere. `"console"`: three.js's `ConsoleRenderer` of [console/](../console/README.md), for hosts without a WebGPU device. |
| `hybrid` | For `renderer: "hybrid"`, select `quality` (`low`, `medium`, `high` or `ultra`) and override individual [lighting and resolution settings](../webgpu/HYBRID.md#quality-and-reconstruction). Each explicit field takes priority over the preset. |
| `resolution` | The tallest drawable the project wants. Choose 540, 720 (default), 900 or 1080. Players can cap it lower. |
| `poster` | A 16:9 or wider picture for the library, relative to the repository or an `https` address. Players see a new one without an app update ([when](CONTENT-UPDATES.md)). |
| `web` | The browser version, if any (`https`). The app links to it. |
| `package` | Where the package is published (`https`): a folder URL ending in `/`, or the address of its `files.json`. |
| `input` | Declare the schemes the project implements and the hardware each needs. See [android/INPUT.md](../android/INPUT.md). |
| `controls` | For a project that polls the Web Gamepad API use `{ "gamepad": "standard" }`. This is the package default when `input.gamepad` is present and `controls` is omitted. Explicit mappings take priority. |
| `guide` | The library hint, initial instructions and button rows in the Android Controls page. |
| `hosts`, `viewport`, `requires`, `enhances` | Which hosts it is for and what it needs of them: [HOSTS.md](HOSTS.md). |
| `contents` | Instead of `entry`: a repository of several projects ([HOSTS.md](HOSTS.md#several-projects-in-one-repository)). The clients open single projects for now. |
| `companion` | Optional second-screen shortcuts and the initial tab for a new player. |

A shortened [EdinburghRT manifest](https://github.com/threert/EdinburghRT/blob/main/threert.json) shows how a single walk supports a phone, handheld and desktop.

```json
{
  "name": "EdinburghRT",
  "id": "app.threert.edinburgh",
  "version": "2.0.0",
  "build": 3,
  "root": "walk",
  "entry": "walk/walk.ts",
  "html": "walk/threert.html",
  "assets": "walk/scene",
  "renderer": "hybrid",
  "resolution": 900,
  "poster": "docs/after-rain.webp",
  "web": "https://edinburgh.threert.app/play/",
  "package": "https://edinburgh.threert.app/threert/v2/",
  "input": {
    "gamepad": { "needs": ["input.buttons", "input.analog.left", "input.analog.right"] },
    "touch": { "needs": ["input.touch"], "controls": "page" },
    "keyboard": { "needs": ["input.text", "input.pointer"] }
  },
  "controls": { "gamepad": "standard" },
  "guide": {
    "hint": "Left stick walks · Right stick looks · A starts the guided walk",
    "rows": [["Left stick", "Walk"], ["Right stick", "Look"], ["A", "Guided walk"]]
  },
  "companion": { "defaultTab": "controls", "deck": [{ "label": "Tour", "action": "KeyM" }] }
}
```

`input.gamepad` is a promise that the page implements controller play. A phone still needs a declared touch scheme and actual on-screen controls. Use `page` when the page draws them and `direct` when interaction with the scene itself is the game. The open-source [demo-kit](https://github.com/threert/demo-kit) provides twin sticks, labelled actions and a controls legend. The [walk](https://github.com/threert/EdinburghRT/tree/main/walk) shows how to sample them and apply continuous movement in the existing game loop.

## Build the package

```sh
node <ThreeRT>/cli/threert.ts package --project .        # writes .threert/package
```

| File | |
| --- | --- |
| `index.html` | The `html` file, or an empty page |
| `game.js` | The entry and everything it imports, as one ES module. `three`, `three/webgpu`, `three/tsl` and the addons the runtime ships come from the app, not the bundle. Top-level `await` works; the entry must not `export`. Up to 32 MiB. |
| `game.css` | The styles that the entry imports, where it does. `index.html` links them at the end of its head. |
| `<assets>/…` | The asset folder, at the same path below `root` as in the repository |
| `files.json` | Every file with its size and SHA-256, the renderer and its settings, and the page's module plan |

### A project of Vite

A project whose `package.json` lists `vite`, with a `vite.config.*` or a `vite build` script, is built by its own Vite
([cli/README.md](../cli/README.md#a-project-of-vite)). Its package has the page and the files of that build, and the public
folder at the site root:

| File | |
| --- | --- |
| `index.html` | The page as Vite built it, when it is the `entry` |
| `game.js` | Vite's script, with three.js from the app |
| `assets/…` | The styles and files that the code imports, under the names Vite gave them |
| everything else | The public folder, the `assets` folder if there is one besides, and what plugins have added |

- The scripts of the page run as they do in a browser: classic ones in document order, deferred ones, then the modules, then
  `DOMContentLoaded` and `load`. The whole page is there before the first of them. A script file has to be in the package;
  one from another server is not loaded.
- What a classic script declares with `var` or `function`, or sets on `window`, is there for the scripts after it. What it
  declares with `let`, `const` or `class` stays its own.
- In an iPhone app these scripts are compiled when it is built. `threert` warns of one that cannot be.
- `needs` takes files of the public folder as well, by their path in the project: `"public/scene/whole*.bin"`.
- `game.js` and `files.json` are the package's own names, which the public folder cannot use.

The CLI expands named lighting presets into portable values in `files.json`.
Older players read `hybrid`. Updated players can also apply optional `hybridV2`
settings. See the [compatibility contract and release checks](HYBRID-PACKAGES.md).

A format-1 example follows.

```json
{
  "format": 1, "name": "EdinburghRT", "id": "app.threert.edinburgh", "version": "1.0.0",
  "renderer": "hybrid", "entry": "game.js", "html": "index.html", "resolution": 1080,
  "hybrid": { "renderScale": 0.667, "upscaler": "auto", "rayScale": 0.5,
    "shadowSamples": 4, "aoSamples": 12, "diffuseSamples": 6, "reflectionSamples": 8,
    "reflectionBounces": 1, "maxTransparentLayers": 8, "maxTransmissionCrossings": 8 },
  "hybridV2": { "targetFps": 60 },
  "modules": { "game.js": { "sha256": "…", "length": 15312, "edits": [] } },
  "files": { "game.js": { "bytes": 15402, "sha256": "…" }, "scene/streets.bin": { "bytes": 52428800, "sha256": "…" } }
}
```

## Publish it

Upload the folder to any static `https` host, all on one origin: GitHub Pages, Cloudflare R2 or Workers, S3. Then
set `package` to its address and push `threert.json`. The app reads `threert.json` from the default branch
(`raw.githubusercontent.com/<owner>/<repo>/HEAD/threert.json`), so a project is live as soon as both are up.

- Serve every file exactly as listed. A file whose digest differs is refused, and the project does not start.
- Files may be compressed in transit (`Content-Encoding: br` or `gzip`); the digest is of the decoded bytes.
  `bytes` in `files.json` stays the decoded size (what the player keeps). The app shows the download size by asking
  the host: a `HEAD` for each file with `Accept-Encoding: gzip, deflate, br`, whose `Content-Length` is what the file
  moves. Serve large files pre-compressed with a `Content-Length` (R2 objects stored with `Content-Encoding` do) so
  the size is exact; a file compressed on the fly, with no length, counts at its full size and the size shows as "≈".
- New format-1 packages carry `input`, `controls`, `guide` and `companion` together. Android reads the
  repository declaration for library admission and the installed package's profile at launch, including
  offline. Older plans inherit the repository declaration. The CLI includes a compatibility poller for
  self-managed standard controllers on older mobile players that forward raw events without a profile.
- To update, publish the new folder and its `files.json`. When a player presses Play, the app compares `files.json`
  with its installed copy and downloads only the files that changed. The library also says beforehand that an update is
  there, or why this app cannot open it: see [content updates](CONTENT-UPDATES.md).
- The page fetches only from the package's origin. It cannot load other sites, so keep every file in the package.

## Selecting an entry and storing optional content

A native project can accept a link such as `threert://github.com/studio/album/open/exhibition/evening`.
The client still resolves `studio/album` as a normal project. After it starts, a matching project may read
`ThreeRT.entry` as `"exhibition/evening"`. An entry contains one to four slash-separated keys. Each key
matches `[a-z0-9][a-z0-9-]{0,47}`. The original link stays in the host. Only a well-formed key for the
opened repository reaches the page. Unknown entries should return the user to a chooser. Always resolve
keys against the application's own trusted directory. Let the user confirm a large download.

Keep the assets needed to open the chooser in `files.json`. An application can also publish immutable
optional data under its package origin and list its hashes and sizes in a small pinned file. These objects
are fetched only on demand. The project's normal network restrictions still apply. Verify optional files
against the pinned hashes before decoding. Store verified inputs or locally prepared outputs with
`ThreeRT.content` when `ThreeRT.capabilities.storage` includes `"content"`. A browser, an older client
or an unscoped session may have no such store.

The native host owns the namespace and exposes asynchronous `status`, `read`, `put` and `commit` operations.
It checks hashes on read and on write, and accepts an index replacement only if its revision matches and
all the requested blocks are present. Query the reported limits before starting. The current host allows
2 GiB of blocks per project, 8,192 files of up to 16 MiB each and a 4 MiB index. Downloads and old revisions
also count until collected. A guest has no access to other projects' objects or to a filesystem path.

See [optional content groups](../packages/three/README.md#optional-content-groups) for a cancellable
installation helper. Directory schemas, content categories, author approvals and interactive modes belong
to the application. They add no fields to `threert.json`.

## What the page runs in

The package plays in the same native page as the Meshy Land titles on Android: JavaScriptCore with a browser-shaped
DOM, `WebGPURenderer` on Metal (macOS, iPhone), Direct3D 12 / Vulkan (Windows) or Vulkan (Android), and the HTML of `index.html` in a web view
over the game ([android/README.md](../android/README.md)).

- **Keyboard and mouse.** `keydown`/`keyup` with `code` and `key`, pointer events from the mouse, `wheel`, and
  `requestPointerLock()` for mouse look (`movementX`/`movementY` while locked, Esc releases it).
- **Controller on Android.** With a standard profile, poll `navigator.getGamepads()` once per frame.
  A controller appears on first input. Axes 0/1 and 2/3 are the left and right sticks. Apply a radial
  dead zone. Use the button's `pressed` flag for holds and detect rising edges for toggles. On blur or
  disconnection, drop held inputs. `ThreeRT.device.inputScheme` reports the admitted scheme, so a
  game can show the right controls before the first button press. The pad also works in Touch mode.
  `pad.vibrationActuator` shakes a handheld that has a motor ([android/INPUT.md](../android/INPUT.md)).
- **Touch (iPhone, iPad, Android).** Pointer events with `pointerType: "touch"` and one `pointerId` per finger, and
  `matchMedia("(pointer: coarse)")` matches. The page draws its own touch controls: `createWalkControls`
  of `@threert/three/controls` has them for walking about (left thumb walks, right thumb looks), together with keys, mouse
  and controller.
- **Ray tracing switch.** For `"hybrid"` projects the window has a ray tracing switch (⌘T on the Mac). It turns
  the ray-traced passes off and on; the game does not need to handle it. On iPhone it takes
  an iPhone 15 Pro or later (hardware ray queries); older iPhones draw raster. On Android it is **Settings ›
  Ray tracing** plus, in play, a pill over the picture on a phone, the game menu's header and first row on a
  handheld, and the lower screen's header on a two-screen handheld ([the design](RAY-TRACING-SWITCH.md)); it takes
  Vulkan ray queries (`VK_KHR_ray_query`: Snapdragon 8 Gen 2 / Adreno 740 or later). A handheld replaces
  the ray budget of the project's `hybrid` block with its own: shadows of the sun and up to three lamps, ambient
  occlusion and one bounce of diffuse light, without reflections, at a steady 30 fps. The traced view is up to
  1200 × 675, follows the GPU's load, and is reconstructed to 1920 × 1080. EdinburghRT holds 30 fps on the AYN Thor
  that way. A game with expensive effects of its own calls `renderer.reserveGpuTime?.(milliseconds)`, so that the
  view leaves room for them. With tracing off three.js unrolls every point light into each material's
  shader; the Adreno 740's driver cannot link a physical material with clearcoat and about 20 lights or more, so the
  Android client draws such a material without its clearcoat while tracing is off.
- **Size.** The page is a 960 × 540 CSS-pixel stage scaled to the window, 16:9 with bars if needed. The drawable is
  up to `resolution` pixels tall. On Android a game without ray tracing gets as many pixels as the device keeps up with:
  `devicePixelRatio` changes and the window gets `resize`, as in a browser. Give the renderer its new pixel ratio there.
