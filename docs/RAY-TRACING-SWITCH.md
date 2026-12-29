# The ray tracing switch

Every ThreeRT client (macOS, Windows, iPhone, Android phones, Android handhelds with one or two screens) gives a
person the same control over ray tracing, in the same words, with the same states. This is that design; the clients
implement it in their own toolkit.

[Package compatibility](HYBRID-PACKAGES.md) covers how the player reads lighting
settings before it creates a renderer. An unknown optional setting must leave
the switch usable.

## What it switches

A project with `"renderer": "hybrid"` (docs/PROJECTS.md) draws three.js and traces shadows, reflections and bounce
light with ray queries on top. **Off** draws the same scene without the traced passes: faster and flatter. Titles
that draw raster only (Meshy Land's catalog, plain WebGPU projects) have nothing to switch, so no switch is shown for
them.

## One state, six cases

The page reports `{type:"rayTracing", enabled, available, reason?, adapter?}` (android/runtime/dom.ts) after every
change and once after the first frame. `reason` comes only with `available: false`: `"hardware"` when the GPU has no
ray queries, `"unavailable"` when it has them but the traced passes did not start. `adapter` is the GPU's name. The
shell adds what only it knows (a GPU that cannot draw the project raster). Every client shows the same six cases:

| Case | When | The pill | The switch |
| --- | --- | --- | --- |
| **On** | traced | lamp lit (tungsten), `RT On` | enabled |
| **Off** | raster by choice | lamp dark, `RT Off` | enabled |
| **Switching** | asked, not yet reported (pipelines rebuild; can take a second) | lamp pulsing | disabled until the report |
| **No hardware** | `available: false, reason: "hardware"`: the GPU has no ray queries | `Raster`, muted, with ⓘ | disabled; reason: *This GPU has no ray tracing hardware, so this project is drawn raster.* |
| **Locked on** | the shell saw this project lose the device with tracing off on this GPU | lamp lit, `RT On` with a lock | disabled; reason: *This GPU can't draw this project without ray tracing.* |
| **Not hybrid** | the title is raster only | none | none |

Before the first report the pill shows the preference, dimmed.

## Where it lives

1. **Settings › Graphics › Ray tracing** (On by default) on every client, in these words:
   - title `Ray tracing`, a switch;
   - description *Traced shadows, reflections and bounce light in projects that support it. Off draws them the
     ordinary way: faster, flatter.*;
   - a capability line for this device, filled from the last report or the adapter: *This GPU traces rays
     (‹GPU name›)* or *This GPU has no ray tracing hardware: projects draw raster.*

   It is the default for every hybrid project. Changing it during play changes the running project too.

2. **In the player, one pill**, visible the whole time a hybrid project plays (it never hides while walking), in the
   same place on a given client:

   | Client | Where | Also |
   | --- | --- | --- |
   | macOS | right end of the app bar (`RayToggle`) | Game menu › Turn Ray Tracing Off/On, ⌘T |
   | Windows | right end of the app bar | Ctrl+Shift+T |
   | iPhone | top-right corner, in the side bar when there is one | long-press: the explainer card |
   | Android phone | top-right corner over the picture, beside the menu button | the menu sheet's first row |
   | Android handheld, one screen | the menu sheet: first row of its first page, and a chip in the sheet's header | D-pad focus, A toggles |
   | Android handheld, two screens | the lower screen's header, always shown (not inside a page) | the same row in Controls |

   The pill is a button: one click or tap toggles. Its explainer (hover on desktops, long-press on touch, ⓘ in the
   menus) says: *Ray tracing on: shadows, reflections and bounce light are traced by the GPU. Off: the same scene
   drawn the ordinary way, faster and flatter.*

3. **Feedback.** On every change a short notice (1.5 s, top centre, over the picture): `Ray tracing on` or
   `Ray tracing off · drawn raster`. The lamp eases between lit and dark.

## Rules

- **One preference per device**, shared by all hybrid projects; the in-player switch writes it. No per-project
  preference, except the lock below.
- **On launch**, the host sends the effective choice in `boot.rayTracing` before creating a hybrid renderer.
  A saved Off must apply even to the first report during loading. At reveal, the host sends the current
  choice again in case it changed while the project was loading.
- **Many lamps.** three.js writes its lighting into a shader once for each lamp, which no compiler takes well for a hall
  with two hundred. With tracing off, a scene with more than 16 point and spot lights is drawn with three.js's clustered
  lighting instead (`packages/three/src/hybrid/passes/camera/lamps.ts`), unless the page has set a `renderer.lighting` of its own.
- **The lock.** If a project loses the device (or fails to build its raster pipelines) while tracing is off, the
  shell records `rasterBroken[projectId] = adapter name`, reopens the project traced and shows *This GPU can't draw
  this project without ray tracing, so it stays on.* While the record matches the adapter, that project's switch is
  locked on. A new client version clears the records (a fixed driver or engine gets another try).
- **No gamepad chord.** Games own the buttons; on handhelds the switch is in the menu.
- **No switch for raster titles**, and none in the library: the library card may say `Ray traced` for hybrid
  projects, as a fact, not a control.
- The switch never restarts the project: the page swaps the traced passes in place.
- Titles may show their own indicator (threert/demo-kit's chip reads the same report); the client's pill is the
  control.

## Words

| | English | 中文 |
| --- | --- | --- |
| name | Ray tracing | 光线追踪 |
| compact | RT On / RT Off / Raster | 光追 开 / 光追 关 / 光栅 |
| no hardware | This GPU has no ray tracing hardware, so this project is drawn raster. | 这块 GPU 没有光追硬件，此项目以光栅方式绘制。 |
| locked | This GPU can't draw this project without ray tracing. | 这块 GPU 关闭光追后无法绘制此项目。 |
