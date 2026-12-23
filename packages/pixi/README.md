# @threert/pixi

Hardware path tracing for [PixiJS 3D](https://github.com/pixijs/3d) (`@pixi/3d`): a `View3D` whose scene
[ThreeRT](https://threert.dev) traces, on the canvas and the GPU device of the rest of the Pixi stage.

```diff
-import { View3D } from "@pixi/3d";
+import { PathTracedView3D } from "@threert/pixi";

-const view = new View3D({ autoResize: true, toneMapping: "aces" });
+const view = new PathTracedView3D({ autoResize: true, toneMapping: "aces" });
 app.stage.addChild(view, hud);
```

The scene graph, the camera, the lights and the materials stay Pixi's. `PathTracedView3D` extends `View3D`, comes in the
stage's draw order as any view does (tint, alpha, blend modes, masks and filters are Pixi's own), and where there is no
path tracer, which is every browser, it draws as `View3D` does (`PathTracedView3D.supported`).

## Every sprite is a light

A `RenderTexture` in a material's emissive or base colour slot is live: what Pixi draws into it is on the surface in the
same frame, and lights the scene. It goes from Pixi's texture to the path tracer's on the GPU, never through the CPU.

```ts
const screen = RenderTexture.create({ width: 960, height: 720 });
const tube = new Mesh3D({ geometry, material: new Material3D({ baseColor: 0x050505, emissive: { texture: screen, strength: 1 } }) });
// Each frame:
renderer.render({ container: game, target: screen });
renderer.render(stage);
```

[`pixi/demo`](../../pixi/demo) is that: a 2D game on a television that lights a room.

## Options beyond `View3D`'s

| Option | What it does |
| --- | --- |
| `split` | How much of the view's width, from the left, is Pixi's raster picture of the same scene: 0 traces it all, 1 none |
| `path.depthOfField` | `{ focusDistance, fStop, sensorWidth? }`: a thin lens |
| `path.fog` | Air that light scatters in |
| `path.shadows` | `"all"` (default): every light casts shadows. `"authored"`: those whose `castShadow` is set |
| `path.pictureLight` | How many times brighter a live picture lights the scene than it looks to the camera. 1 (default) is physical |
| `path.overrides` | Over the engine's preset, such as `{ post: { bloom: { intensity: 0.4 } } }` |

`view.stats` has the last frame's GPU time, traced resolution and triangle count.

## What is traced

| Pixi 3D | |
| --- | --- |
| `Mesh3D`, `Model3D` (glTF), `BatchedMesh3D`, skins, morph targets, billboards, vertex colours, flat shading | traced |
| `Material3D`: base colour, metallic-roughness, normal, occlusion, emission, specular, IOR, clearcoat, transmission with absorption, alpha mask and blend | traced |
| `PhongMaterial`, unlit materials | traced (the exponent as a roughness) |
| Directional, point, spot and ambient lights; hemisphere and cube map environments | traced |
| Sheen, iridescence, anisotropy | drawn without them |
| Custom shader bits, `Pass3D` post effects (`view.passes`), a view's `fog`, particles, sprites and lines in 3D | the raster renderer's only |
| Orthographic cameras | drawn as a perspective camera |

A material, camera or fog that is drawn otherwise is said once on the console; post passes, shader bits, particles and
sprites are left out silently. One `PathTracedView3D` is traced at a time.

## Running it

The path tracer is native. The host is [`pixi/`](../../pixi) in this repository (macOS on Apple silicon is what it has
been run on):

```bash
npm ci
node tools/build.ts --renderer pixi --entry my-app.ts
pixi/target/release/threert-pixi --size 1280x720
```

PixiJS and PixiJS 3D run there unmodified, on JavaScriptCore and a native `navigator.gpu`. Written for `@pixi/3d` 0.2.1,
which is an open beta: a later one may move what this package reads.

MIT licence.
