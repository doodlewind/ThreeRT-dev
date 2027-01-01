# @threert/three

Hardware path-tracing renderer layer (`PathTracedRenderer`) for unmodified vanilla [Three.js](https://threejs.org/) (`three` 0.188).

[![license](https://img.shields.io/npm/l/@threert/three)](https://github.com/meshy-dev/ThreeRT/blob/main/LICENSE)

Instead of rewriting a scene against a custom scene graph, import standard `three` and its official addons (`GLTFLoader`, `HDRLoader`, `EXRLoader`, `OrbitControls`, `RoomEnvironment`, `AnimationMixer`) and hand `scene` and `camera` to `PathTracedRenderer`. ThreeRT diffs the live `THREE.Scene` into its hardware-accelerated BVH (`TLAS` / `BLAS`) and path-traces indirect bounce light, soft area shadows, glossy/mirror reflections, dielectric glass refraction, skeletal deformations, and physical sky atmospheres in real time.

## Install

```bash
npm install three @threert/three
```

## Entry points

| Import | What it is |
|---|---|
| `@threert/three/path` | Path tracing: `PathTracedRenderer` takes the place of `THREE.WebGLRenderer`, and ThreeRT draws every pixel. `@threert/three` exports the same. |
| `@threert/three/tsl` | The same renderer with three.js node materials (TSL) compiled. |
| `@threert/three/hybrid` | Hybrid ray tracing: `HybridRenderer` is three.js's own `WebGPURenderer`, which draws the image, with ray-traced lighting added. `enableHybridRayTracing(renderer)` adds it to a `WebGPURenderer` that exists already. |
| `@threert/three/virtual` | [Virtual geometry](#virtual-geometry): meshes of any size, streamed so that no error on the screen exceeds a pixel. |
| `@threert/three/batching` | [Batching](#batching): objects with the same geometry and alike materials become one draw, and the shadows of what stands still are kept. |
| `@threert/three/tessellation` | [Adaptive tessellation](#adaptive-tessellation): the GPU makes the triangles that a height or normal map stands for, as many as the view needs, for the camera and for rays alike. |
| `@threert/three/preview` | [Bounded previews](#bounded-previews), verified downloads, loading progress, camera limits and a still panorama. |
| `@threert/three/preview/build` | Node tools to package a finite set of content-addressed files. |
| `@threert/three/preview/render` | Offscreen material preparation and an optional check of the rendered view before revealing a canvas. |
| `@threert/three/virtual/slice-build`, `@threert/three/virtual/slice` | Cut a mesh at a chosen tolerance offline and decode it for the regular virtual pipeline. |
| `@threert/three/start` | `start()` gives a page the finest of its versions that the device has the memory for, in ThreeRT and in browsers, phones included. [A page that fits every device](../../docs/HOSTS.md#a-page-that-fits-every-device). |
| `@threert/three/controls` | `createWalkControls()`: walking about in a scene by keys and mouse, controller or two thumbs, read in the same way whichever it is. The stick for the thumb shows where `ThreeRT.device.inputScheme` is `touch`. |

For full path tracing, use `PathTracedRenderer` and `PathTracedRendererParameters` from `@threert/three/path`. The renderer exposes `isPathTracedRenderer`. For hybrid lighting, create a `HybridRenderer` from `@threert/three/hybrid` and check `renderer.hybridStats?.active` after a draw.

## Hybrid ray tracing for WebGPURenderer

For three.js **r188** applications using `three/webgpu`, the optional `@threert/three/hybrid` entry adds ray-traced lighting to the main view. The ThreeRT hybrid host exposes native ray queries. With an ordinary WebGPU device the pass forwards the draw to the existing renderer.

```ts
import { HybridRenderer } from "@threert/three/hybrid";

const renderer = new HybridRenderer();
await renderer.init();
renderer.setAnimationLoop(() => renderer.render(scene, camera));
```

`HybridRenderer` extends `WebGPURenderer`. Three.js creates the device. The first eligible main view creates the ray pass. Inspect `renderer.hybridStats?.active` after rendering.

If your game requires Meshlet, declare `rendererRequirements.requiredFeatures` with `["meshlet"]` in `threert.json`. The host verifies support before loading game code and installs the pipeline during initialization. You can also supply your own instance before calling `init()`.

```ts
import { HybridRenderer } from "@threert/three/hybrid";
import { MeshletDrawingPipeline } from "three/addons/pipelines/MeshletDrawingPipeline.js";

const renderer = new HybridRenderer();
renderer.drawingPipeline = new MeshletDrawingPipeline();
await renderer.init();
```

Standard drawing remains the default. Three.js prepares meshlets progressively. To prepare them before the first draw, call `await renderer.compileAsync(scene, camera)` once the scene is ready.

The guide and color passes share one meshlet selection, including culling, detail levels and instance transforms. Skinned meshes and materials with custom coverage, including `Discard()` in color or opacity graphs, use ordinary draws alongside eligible batches. Coverage inspection may require ordinary draws for a whole view. An application render-object hook or an unknown drawing pipeline keeps control of drawing and skips ray tracing.

For an application MRT named `velocity`, rigid motion follows each camera, source object and local instance across batch reordering and transitions to ordinary drawing. The pass reuses compatible batches from the scene and camera render list, including those prepared by Three.js. Detaching the pass releases its own lookup buffers. Three.js still owns and invalidates its batches when the view changes.

With `VisibilityBufferDrawingPipeline`, hybrid draws use hardware rasterization. A camera that also uses software visibility keeps separate batches for the two modes.

Ray queries keep the original triangles of the selected scene objects, including offscreen casters. Simplified surfaces can differ from this geometry. To reduce self-intersection, the pass checks the source instance and face orientation within a pixel of the visible surface. Meshes with multiple detail levels can incur one short ray per shaded sample and an extra attachment. To compare against the original geometry, set both `lodThreshold` and `coarseScreenRadius` to zero in Three's drawing pipeline. This also removes the attachment for meshlet surface IDs.

For an existing plain `WebGPURenderer`, install a detachable pass once per renderer. A renderer created by the native entry already manages its main view.

```ts
import { enableHybridRayTracing } from "@threert/three/hybrid";

await renderer.init();
const hybrid = enableHybridRayTracing(renderer, { quality: "medium", denoiser: "temporal" });
await renderer.compileAsync(scene, camera);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
// Set hybrid.enabled = false to bypass the pass, or call hybrid.dispose() to detach it.
```

A unique current color `PassNode` presented by a `RenderPipeline` can be traced on frame one, including `mrt({ output, normal: normalView })`. Configure the pass first and use `await scenePass.compileAsync(renderer)` to prepare it. Check `hybrid.stats.pipelineSource` for `"compileAsync"`, `"cache"` or `"render"` on a traced frame. The API also works without a compile call. On manually filled full-size HDR targets, automatic selection takes one presentation. Set `target.texture.userData.threeRTMainView` to `true` to choose a target immediately or `false` for a raster-only draw. See [Nightline 04](https://github.com/meshy-dev/ThreeRT/blob/main/webgpu/sample/nightline.ts) for a pure Three.js entry.

Shadows, ambient occlusion and indirect light have shaders and passes of their own. They run on the same scene and sampling state. Only the shaders that light a hit contain the material graphs, and a change of one effect keeps the pipelines of the others.

With hardware reflections, the indirect phase traces its rays first and then shades only the hits that need it, sorted by material. Compare `materialBinning: true` and `false` on the target GPU. The scratch budget `materialBinBudgetMiB` defaults to 64 per pass. The pass reuses one tile of storage and keeps sample counts unchanged. Check `hybrid.stats.materialBinning`, `materialBinningReason`, `materialBinBytes` and `materialBinTiles` for the selected path and its cost.

With traced shadow lights, the depth and color draws use the same effective shadow state. Changing `renderer.shadowMap.enabled` still controls raster shadows on receivers without traced ones, such as transparent surfaces. A lighting context that used this setting rebuilds on a change. The pass restores the application's settings even if a draw throws.

`normalBias` sets the minimum ray origin offset in world units (default 0.002). For a receiver reconstructed from the raster depth buffer, the pass also estimates the depth uncertainty along the geometric normal. It uses the larger of the minimum and that estimate, limiting the estimate to half a pixel at the receiver. Secondary hits use the configured offset alone. Setting `normalBias` to zero disables both offsets. To inspect stability at different near planes, run `node tools/check-hybrid-relight.ts` with a native Hybrid build. The range scene checks direct shadows and sky light on flat and tilted surfaces 6 to 348 units away.

Keep using `material.needsUpdate = true` after editing a node graph. The hybrid pass revalidates supported surface expressions and their bindings on a material revision. Uniform values stay live. Replacing a uniform or texture can require a new binding even when the shader text is identical. Graphs with `Fn` closures, custom classes or vertex programs are compiled again on a revision.

To limit primary rendering without resizing the canvas, pass `{ maxRenderPixels: 1920 * 1080, targetFps: 60 }`. Each option also works alone. These controls select temporal HDR reconstruction by default. Set `upscaler: "dlss"` or `upscaler: "fsr"` for a supported enhanced build. The latter uses the AMD FSR SDK on Windows Vulkan. `stats.upscalerVersion` identifies the provider actually selected. Inspect `stats.renderWidth`, `stats.outputWidth`, `stats.viewGpuMs`, `stats.dynamicResolution`, `stats.dynamicResolutionFallback` and `stats.reconstructionFallback`. A frame target guides GPU quality decisions and does not cap presentation. See [resolution and reconstruction](../../webgpu/HYBRID.md#primary-resolution-and-gpu-budget) for the supported views and timing limits.

Use `rayScale` for the resolution of the diffuse and reflection rays. Glass and water that see through always send a reflection ray for every pixel. The quality presets set `shadowRayScale` for shadows and AO themselves: every pixel sends its own. For half-resolution shadows and AO with full-resolution reflections, set `{ shadowRayScale: 0.5, shadowSamples: 4, reflectionRayScale: 1 }`, since sample counts are for each cell of 2×2 pixels then. The optional `shadowRayScale`, `diffuseRayScale` and `reflectionRayScale` each accept 0.5 or 1 relative to the primary render size. [Mixed sampling costs and diagnostics](../../webgpu/HYBRID.md#independent-ray-resolutions) explain when this helps.

Set `raySampling: "adaptive"` to let the temporal filter choose per-receiver shadow, AO, diffuse and reflection sample counts up to the configured limits. The default `"sobol"` always uses the configured counts. Check `stats.raySampling` for the effective mode. If another denoiser owns the lighting history, adaptive falls back to Sobol. For diagnostics only, opt into `samplingCounters: true` and call `await hybrid.readSamplingCounters()` after an active draw. This reads the scheduled budgets. `readReflectionCounters()` with `reflectionCounters: true` counts actual first-segment queries separately.

Noisy glossy reflections are smoothed in the picture by default. Use `reflectionDenoising: false` to see them with their history alone. Call `await hybrid.readReflectionDebug("variance")` after a draw to inspect the result. See [diagnostic views, memory and profiling](../../webgpu/HYBRID.md#reflection-filtering-and-diagnostics).

Indirect rays share light through a world-space cache whenever the pass keeps a lighting history. Check `stats.radianceCache` and `stats.radianceCacheReason` for availability. See [how it works and its counters](../../webgpu/HYBRID.md#world-radiance-cache).

Shared [probes](../../webgpu/HYBRID.md#screen-and-world-probes) trace the diffuse light whenever that cache runs. They flicker less than rays of each receiver but lose detail at contacts. There are four times as many with `diffuseRayScale: 1`, which the ultra preset has. Set `screenProbes: false` for rays of each receiver.

Use `hybrid.setDiagnostics("report")` to populate `hybrid.diagnostics` on the next main view. It includes per-draw groups, object paths, material IDs, compiled TSL slots and reasons for omissions. `"coverage"` draws a color preview, and `"off"` stops collection. A regular frame has diagnostics disabled by default. Groups, draw ranges, standard `alphaTest`, clearcoat and filterable cube probes work at secondary hits. Use `mesh.userData.threeRTDecal = true` only for markings intended to project onto nearby receivers. Three.js keeps the camera's transparent sorting. Secondary hits can combine up to four normal-blended layers and approximate tinted shadows from ordinary thin casters. Sharp reflections show sprites, points, lines and additive meshes. Set `userData.threeRTEffect = true` for those that should also light their surroundings, and `false` for those that rays should miss. Use `threeRTComposite` to keep separate draws out of the ray scene.

The hybrid pass can share GPU-computed positions from a supported `positionNode` or standard `displacementMap` between the main draw, depth pass and ray queries. A mesh with a `vertexNode` that uses the projection of the camera is in the ray scene too. Look at `deformedVertices`, `deformationUploadBytes` and `blasBuilds` together. A changed pose still needs a new acceleration structure build. See [Tide Garden](https://github.com/meshy-dev/ThreeRT/blob/main/webgpu/sample/tide-garden.ts) and the [compatibility guide](https://github.com/meshy-dev/ThreeRT/blob/main/docs/HYBRID-REFERENCE.md).

For a `varyingProperty` written in `positionNode`, the camera keeps the vertex writer. Secondary hits can replay it on interpolated inputs. Nonlinear expressions may differ from interpolation of the vertex results. If an RGB-only `colorNode` exceeds the 32-float parameter budget or requires screen derivatives, a ray can still use an independent `opacityNode` for cutouts. The report marks this as partial and identifies the dropped color. Alpha-bearing colors, discards and shared writes prevent this fallback.

Custom lighting at secondary hits supports a `LightingModel` overriding only `direct()` through `setupLightingModel()`. Use the supplied light color and direction to update `reflectedLight.directDiffuse` and `directSpecular`. The report shows `hitModel: "direct"` for this path. Lighting that reads `screenUV` uses a clamped camera projection and is marked partial. Additional lighting hooks, writes to read-only inputs and unsupported lighting properties trigger a fallback diagnostic.

The hybrid pass checks `maxStorageBuffersPerShaderStage` before precompilation and drawing. Material groups, texture transforms, custom attributes and temporal motion can each add a binding. When the current view exceeds the binding count or buffer size limit, it renders with rasterization and reports `rasterReason: "storage-limit"`. The next draw checks the current view again.

[Spectral Bloom](https://github.com/meshy-dev/ThreeRT/blob/main/webgpu/sample/spectral-bloom.ts) uses physical layers, named vertex and instance attributes, TSL coverage and bounded media. Ray hits can follow texture UV channels 0–3, custom scalar or vector attributes, per-object parameters and a separate coat normal. The hybrid pass shares generated hit functions while keeping each record's parameters and textures independent. Compare `stats.programmedMaterials` with `stats.materialPrograms`.

The first frame of a scene prepares every visible object for the camera, in the picture or not, so that turning to it does not stall. Objects that come later are prepared within about 2 ms per frame. Call `await renderer.compileAsync(scene, camera)` behind a loading screen to do that work before the first frame. To place a homogeneous local medium with secondary lighting enabled, add an Object3D with `field.userData.threeRTVolume = {shape:"box", density:0.08, color:0xe0f2ff}`. Its transform scales the unit half-extents. The pass reports `volumes` and `skippedVolumes`.

Use `light.castShadow`, `mesh.castShadow` and `mesh.receiveShadow` as in three.js. Check `hybrid.available` and `hybrid.stats` for the actual render size, traced geometry and reconstruction provider. Use `hybrid.resetHistory()` on cuts. `reflectionMode` defaults to `"hardware"`. `"screen-first"` attempts a screen intersection before the hardware query. `"hit-reuse"` keeps the hardware intersection and tries to reuse previous color for the hit. Both require hardware ray queries and a valid previous image to skip work. For explicit HDR targets and custom compositors use `createHybridPass` directly. See [presets and supported geometry](https://github.com/meshy-dev/ThreeRT/blob/main/webgpu/HYBRID.md).

If a custom presentation node throws while ThreeRT inspects its inputs, the handle returned by `enableHybridRayTracing` exposes the stage and a short error in `hybrid.viewFailure`. The next presentation clears that message before inspecting the graph again. With diagnostics enabled, inspect `hybrid.diagnostics.draws[].issues[].needs` for light and material binding failures. A transient exception in a registered light or a material's light selection is retried on the next scene gather.

## Batching

`@threert/three/batching` draws what is alike in one go. The scene stays as the application made it, and the picture is the same:

```ts
import { enableBatching } from "@threert/three/batching";

const batching = enableBatching(renderer); // a WebGPURenderer, also in a browser
```

It is a drawing pipeline of three.js r188 (`renderer.drawingPipeline`) and does four things:

- **One search.** three.js goes through the whole scene for the picture and again for every shadow map. Here one search serves all of them, and it leaves out bones with nothing to draw below them.
- **Batches.** Meshes with the same geometry whose materials only differ in color, roughness, metalness and emission are one draw. Each has a row with its matrix and these numbers in a buffer, which is written again only where something changed. Every view draws the rows that are in it.
- **Figures.** Skinned meshes with the same geometry are one draw as well. All their bones are in one buffer, and clones that share a skeleton share its part.
- **Shadows that are kept.** For directional lights and cascades, the depth of all that has not moved for 30 frames stays in a map that is somewhat larger than the shadow map. A frame copies the part that the light sees and draws only what moves.

Options are `min` (so many objects make a batch, 4), `skinned` and `stillShadows`. `userData.threeRTBatch = false` on a mesh leaves it out, `batching.enabled = false` draws as before, and `dispose()` takes it away. `batching.stats` has the draws of the last frame and, by reason, the objects that kept their own: transparent and node materials, instanced and morphed meshes, several materials on one mesh, callbacks of the application, sheared and mirrored matrices.

With the rays of `HybridRenderer` only shadow maps are in batches. The rays ask for each object of the picture, so that these still have a draw each. Nothing is in a batch while the renderer writes `velocity` or for an `ArrayCamera`. Where three.js falls back to WebGL 2, which has no storage buffers, everything is drawn as without the add-on.

Measured with the stress scene of [ThreeBlood](https://github.com/ThreeNativeHQ/threeblood) (MIT: 1,080 meshes, among them 120 figures of two meshes with 65 bones, 14,000 instances, four cascades), on an Apple M5 at 1280 × 720 without a cap on the frame rate:

| | three.js r188 | with batching |
| --- | --- | --- |
| Draws in a frame, Chromium 161 | 4,580 | 22 |
| CPU in a frame, Chromium 161 | 13.7 ms | 2.4 ms |
| Frames per second, Chromium 161 | 72 | 345 |
| Frames per second, native, no rays | 60 | 275 |
| Frames per second, native, hybrid with rays | 29 | 40 |

Scenes that are limited by the GPU, and those that are instanced already, gain much less.

## Adaptive tessellation

`@threert/three/tessellation` gives a three.js scene the relief that its maps only paint. One call at the start, and before every frame compute shaders cut the meshes with relief into triangles that are about six pixels long in the picture, and move their vertices by the height map:

```ts
import { HybridRenderer } from "@threert/three/hybrid";
import { enableAdaptiveTessellation } from "@threert/three/tessellation";

const renderer = new HybridRenderer();     // or three.js's WebGPURenderer, without rays
await renderer.init();
const tessellation = enableAdaptiveTessellation(renderer);
```

Where `enableHybridRayTracing` adds rays to an existing `WebGPURenderer`, call `enableAdaptiveTessellation` after it.

Every mesh with a `displacementMap` takes part. Its own vertices no longer decide how fine the relief can be, so a plane of two triangles is enough. With `{ normalMaps: true }` so does every mesh whose `normalMap` tiles: the heights are integrated from the slopes on the GPU, once for each map. The scene stays as it is: geometries, materials and the graph are what the application made them, also for its raycasts and physics, and `tessellation.enabled = false` brings back the same pixels as before.

WebGPU has no tessellator stage. Six compute passes do its work, and write an ordinary vertex and index buffer that stays on the GPU. That is what lets hardware ray tracing in: the rasterizer draws these buffers, and the acceleration structure is built from the same ones, so shadows, reflections and bounced light meet the relief that the camera sees.

- **Levels.** Each edge gets a level between 1 and 128 segments from its length and its distance, and never finer than the texels of the map. Triangles on both sides of an edge compute the same level, so there are no cracks. Levels are fractional: vertices slide out of an edge as it gets closer, and nothing pops. Rays go everywhere, so what is beside or behind the camera has its relief too, with edges up to four times as long (two levels less). A camera that turns has only those cells made again that come into the picture or leave it.
- **Budget.** `maxTriangles` (1,000,000) holds for all meshes together. Where a view wants more, all edges get longer. `stats.bias` says by how many levels.
- **Cost.** Meshes larger than two cells of `cell` units (8) are made cell by cell. A cell is made again when the camera has moved by 3 % of its distance to it, so the near ones often and the others only now and then. A camera that stands still costs nothing. The buffers take some 250 to 350 bytes for each triangle, which `stats.bytes` adds up. A million triangles more also cost the rasterizer and the rays something: in EdinburghRT at 1080p with full ray tracing on an Apple M5, a frame went from 63 to 81 ms, and to 85 ms while the camera moved. Lower `maxTriangles` or raise `pixelsPerEdge` where that is too much.

`userData.threeRTTessellation` on a mesh or a material sets more, or is `false` to leave one out:

```ts
material.userData.threeRTTessellation = {
  map: heights, scale: 0.04, bias: -0.02,   // a height map for a material that has none, such as one with a normal map
  depth: 2,                                 // of a normal map: deeper than its slopes say
  smooth: 0.75,                             // rounds the mesh between its normals (Phong tessellation)
  seam: 0.02,                               // flat that close to borders, folds and seams of the uv, which so stay closed
  distance: 40,                             // relief of normal maps ends here
};
```

### Surfaces from nodes

A flat wall with a picture of stains stays a flat wall. `bakeSurface` turns a procedural surface, written in TSL, into the maps of an ordinary material that agree with each other: colour, roughness, a normal map from the slopes of the heights, and the heights themselves, for adaptive tessellation.

```ts
import { applySurface, bakeSurface } from "@threert/three/tessellation";
import { mix, mx_worley_noise_float, smoothstep, vec3 } from "three/tsl";

const maps = await bakeSurface(renderer, uv => {
  const chipped = smoothstep(0.3, 0.35, mx_worley_noise_float(vec3(uv.mul(6), 0)));
  return { height: chipped.mul(0.02), color: mix(vec3(0.35, 0.12, 0.07), vec3(0.7, 0.66, 0.58), chipped), roughness: 0.9 };
}, { size: 2048, width: 2, depth: 0.02 });   // 2 m of wall, relief of 2 cm
applySurface(wall.material, maps);
```

`height` is in the units of the scene, and `width` is how many of them one repeat of the uv covers. For maps that repeat, the nodes have to as well. `depth` and `level` are the Scale and the Midlevel of Blender's Displacement node. TSL's `mx_` noises come from MaterialX and play the part of Blender's Noise, Voronoi and mix nodes, so a node tree can be written again here by hand; displacement maps that were baked in Blender go straight into `displacementMap`. Scanned textures can be sampled in the same function, and mixed.

A `displacementMap` moves borders and seams as in three.js, where faces with different normals or heights come apart; `seam` keeps them together. `tessellation.wireframe = true` shows the triangles, `await tessellation.prepare(scene, camera)` makes everything before the first frame, and `stats.skipped` counts by reason the meshes that asked and stay as they are: skinned, morphed, instanced and batched meshes, several materials on one mesh, virtual or other geometry from the GPU, a `positionNode`, and node materials on a geometry with attributes of its own, which rays could not read any more. Rays also see no light map on a second uv there. One camera decides for a frame. In browsers without ray queries all of it works for the camera.

## Virtual geometry

`@threert/three/virtual` draws scenes that do not fit in memory. A mesh is cut into clusters of at most 64 triangles offline, and simplified group by group into a graph whose every cut is watertight. At run time three.js r188's `MeshletDrawingPipeline` picks the clusters of each frame on the GPU, and a store keeps in a pool of fixed size what the camera can resolve, now and where it will be shortly. There are no levels of detail to make and none to see changing.

```ts
// When the assets are built (Node, or a worker):
import { buildVirtualMesh, ready } from "@threert/three/virtual/build";
await ready;
const { record, bytes } = buildVirtualMesh({ position, normal, uv, surf, paint, index }, { name: "hall" });

// In the page:
import { VirtualStore, VirtualBatch } from "@threert/three/virtual";
const store = new VirtualStore(renderer, { memoryMiB: 1024 });
renderer.drawingPipeline = store.pipeline;

const mesh = new THREE.Mesh(store.geometry(record, read, proxy), material); // read(offset, bytes): a range of the file
store.add(mesh);
await store.ready(mesh.geometry); // the initial steps are on the GPU
scene.add(mesh);

store.update(camera, height, dt); // once a frame, before the scene is drawn; height in pixels that are drawn
```

The builder takes meshes of any size. Ones of more than 8 million triangles are cut into clusters in portions. A scan of 62 million triangles took four minutes and 12 GB of memory on an Apple M5 and makes a file of 1.9 GB. Give Node room for that with `--max-old-space-size`.

- **The file** holds a mesh as steps from coarse to fine, and any number of them from the start is the whole mesh. Refining reads and uploads only the steps that are new, and giving up detail reads nothing: the store forgets the end of the mesh.
- **Minimum detail.** A vehicle shared by many instances may need several steps before its body and wheels have a usable silhouette. Use `store.geometry(record, read, proxy, { minimumSteps: 3 })` for a record with at least three steps. The first read bundles those steps, `store.ready` waits for them as a unit, and memory pressure can drop only later steps. The default is one. Larger prefixes cost bandwidth and memory even off camera. Count each distinct geometry once and leave room for the other meshes and refinement.
- **Memory.** The pool has a fixed size. When the requested detail would exceed it, the store reduces detail outside the view first (`beside`, up to 6 times), then adjusts targets across the scene (`stats.pressure`). If the minimums alone take most of the pool, keep fewer regions open at once. A resident store requests every step regardless of the minimum.
- **After a leap** the store reads and unpacks first what the picture lacks most, and lets go of what was on its way for the old place. Whoever gives a distance of their own with `nearest` multiplies it by `store.away(center, radius)`, so that it counts for less beside the picture too.
- **Leaves, grass, wires** and other crowds of small things have no surface to simplify. With `aggregate` the builder thins them out and enlarges those that stay, so that a tree keeps its density. Nobody sees that each leaf is a few pixels off: `store.geometry(record, read, proxy, { errorScale: 0.4 })` has the errors of a crown count for less, and draws about a third of the triangles.
- **Materials** are told apart by the two vertex colours `surf` and `paint`. A line between two materials stays where it is until it is thinner than the error, and no material spreads.
- **`VirtualBatch`** draws thousands of meshes with places of their own as a handful of objects. `batch.place(geometry, matrix)` gives a part that `store.add` takes as it would a mesh. `batch.copies(geometry)` is for one mesh at thousands of places, as lamps or windows: they share their detail, and a copy costs something in the frame in which it is placed or withdrawn, and nothing from then on. Every draw costs script in each pass of each frame, some 0.1 ms on a laptop. Where a few hundred parts are spread over many sizes, `new VirtualBatch(material, { sizes: [1024, 8192] })` has them share two draws. The price is memory: 4 bytes for each place times the largest number of clusters in the draw.
- **No late frames.** Meshes of about one size share a draw, and a new or outgrown draw compiles its material on the way. `batch.warm(clusterCounts)` makes the draws of the sizes to come while the scene is loading, and `material.userData.threeRTRoom = clusters => count` says how many instances each needs room for. Say how many there can ever be, not how many there usually are: a draw that runs out of room is made anew and compiled in the middle of a frame, which took 170 ms where it happened. It is asked with the size of a draw, `batch.sizeFor(clusters)`. Keep the `count` of an `InstancedMesh` as it is, with zero matrices in free places: one more moves the rows of all objects behind it. `store.budgetMs` and `store.uploadMiB` bound what a frame takes in, and may be larger while a picture waits. An ordinary mesh is cut into clusters when it first comes into the picture, which takes a laptop some four milliseconds for each thousand triangles: give those that a page adds on the way `userData.threeRTMeshlets = false`, and they are drawn as three.js draws them without this pipeline.
- **`store.replaces(a, b)`** says whether one mesh can take the place of another without a loss, as a district for its streets. A hidden mesh asks for the detail of the distance that `add(mesh, nearest)` gives.
- **People and other things that change their shape** are a row of poses, each a virtual mesh of its own. `material.userData.threeRTMorph = read => ({ now, before })` returns two offsets of a vertex in TSL, to where it is in this frame and to where it was in the last, so that one pose leads into the next and the motion of the picture is right. `read(name)` gives an attribute of the vertex or of the instance. Keep the offsets small against a cluster: its bounds stay those of the pose.
- **Masks and fades.** `maskNode` works on the material of a virtual mesh, in the depth pass too. Two meshes that take turns over a few tenths of a second, each with one half of the same dither pattern as its mask, change without a jump where no geometric error can hide it.
- **To show the clusters**, a material of a virtual mesh with `userData.threeRTDrawn = true` can read `drawnTriangle`, `drawnCorners` and `drawnInstance` in TSL: the number of a pixel's triangle in the pool (a cluster is 64 of them), the weights of its three corners, and the number of the copy. The first two also hold where a ray meets the mesh, as in a mirror.
- **Rays on RTX cards** meet the clusters that the camera draws, chosen on the GPU in every frame by the same rule (RTX Mega Geometry, `VK_NV_cluster_acceleration_structure`, on Vulkan). Mirrors, shadows and indirect light then have all the detail of the mesh. `HybridRenderer` does it by itself, with nothing to switch on. `hybridStats.rayClusters` says how many clusters are in the ray scene, and 0 that rays meet the proxies. Always give a proxy: it is there on every other device, for a mesh that finds no room, for the parts of a `VirtualBatch`, and for an emissive mesh where reflections look for emitters. See [HYBRID.md](../../webgpu/HYBRID.md#clusters-in-the-ray-scene).
- **Rays elsewhere** meet `proxy`, an ordinary small mesh, usually a cut (`cutMesh`). `hybrid.proxyTolerance` is how far it may be off from what is drawn: a ray that starts under the stand-in passes it. It holds for each way a mesh can be drawn, and `hybrid.reserveTriangles` makes room for as many as there will be at once. Leave some air: a table that has to grow stands beside the old one until it is copied, for a moment twice the memory. Where other meshes stand for one to rays (`userData.threeRTTraced = false`), `userData.threeRTRayStart` is how many metres its own rays pass first: foliage needs that, or the few large leaves that rays meet take the light from the small ones that are drawn. What rays alone meet (`"only"`, on a layer the camera does not see) can come in without a stall: with `"soon"` its triangles are packed and its acceleration structure is built, and no ray meets it. Bring in a few tens of thousands of triangles a frame that way, and turn all that belong together to `"only"` at once, in the frame in which what they replace is hidden.

### Bounded previews

For a short visit over a slow connection, choose where the camera can go and which surfaces must hold up at that distance. Include everything needed to look in any direction, move the actors and change the light. Publish each visit independently. A smaller playable area can keep the same vehicle models. The default store continues to stream for open worlds.

Build the assets with Node 24 or later. For a record in a larger file, pass bytes starting at `record.offset`. Only the first `slicePrefix(record, error).bytes` are needed. The optional `allowance` callback should depend only on the group sphere and the entire allowed camera area. Positions use a shared local grid of 1/2048 unit.

```ts
import { sliceMesh } from "@threert/three/virtual/slice-build";
import { bundle, writeParts } from "@threert/three/preview/build";

const cut = sliceMesh(record, bytes, { error: 0.01, normalBits: 14 });
const file = bundle(cut.record, new Map([["surface", cut.data]]));
const resources = writeParts(folder, "hall", file);
const preview = { resources, budget: {
  transfer: resources.reduce((sum, a) => sum + a.bytes, 0),
  unpacked: resources.reduce((sum, a) => sum + a.raw, 0),
  gpu: poolAndTextureBytes
} };
```

Serve the manifest and immutable `.vgb` files over HTTPS or localhost. Keep the files byte-for-byte intact, including their inner compression. Use the default gzip, raw or Zstd. Each part is length-checked and verified with SHA-256. `readBundle` provides views into the decoded buffer. Keep only what you use.

Give the host its own byte limits and an absolute asset directory URL ending in a slash. In this example the application provides an initialized renderer, GPU device, scene, camera, material, proxy, capability check and progress view. Keep the cover visible until the promise resolves.

```ts
import { VirtualStore, type MeshRecord } from "@threert/three/virtual";
import { unpackSlice } from "@threert/three/virtual/slice";
import { preparePreview, presentProgress, readBundle } from "@threert/three/preview";
import { preparePreviewSurface } from "@threert/three/preview/render";

const store = new VirtualStore(renderer, { delivery: "resident", memoryMiB: 96 });
renderer.drawingPipeline = store.pipeline;
await preparePreview(base, preview, { limit, transfer: { concurrency: 3, retries: 1 } }, {
  check: checkDevice,
  stages: [{ name: "geometry", weight: 20 }, { name: "materials", weight: 10 }],
  async prepare([data], work) {
    work.next();
    const { meta, get } = readBundle<MeshRecord>(data);
    const raw = unpackSlice({ record: meta, data: get("surface") });
    const geometry = store.geometry(meta, (at, n) => raw.subarray(at, at + n), proxy);
    const mesh = new THREE.Mesh(geometry, material);
    store.add(mesh);
    scene.add(mesh);
    while (!store.preparation.complete) {
      store.update(camera, height, 0);
      const { installed, total } = store.preparation;
      work.report(installed, total, "bytes");
      await work.yield(0);
    }
    work.next();
    const draw = () => renderer.render(scene, camera);
    await preparePreviewSurface(renderer, draw,
      (done, total) => work.report(done, total, "pipelines"), { signal });
    return scene;
  },
  async present(scene) {
    renderer.render(scene, camera);
    await device.queue.onSubmittedWorkDone();
  }
}, p => presentProgress(p, view), signal);
```

A resident store installs the whole selected set, including hidden meshes. Size the pool for it, leaving room for render targets and transient allocations. A failed transfer, insufficient space, or a rejected frame keeps the scene closed. Dispose of the failed visit, and offer retry, a different scene, a panorama or the native player. Cancel the previous visit before changing scenes. `mountPreview` manages a replaceable canvas and worker.

When a poster or panorama covers the page during loading, set `revealOnReady: true` on `mountPreview`. Start with a hidden canvas and size it from a visible container or the viewport. The host hides the canvas during preparation, reveals it before delivering the ready message, and hides it again on failure or stop. This avoids an empty first frame when a second canvas covers a transferred one. The default leaves visibility under the application's control.

Run `preparePreviewSurface` on an initialized renderer before starting its animation loop. Pass a draw function that respects the current render target, including any post-processing. The helper discovers material variants offscreen, advances the renderer frame to invalidate cached passes, and restores the original target. Add `check: { draw, accept }` alongside `signal` to draw a second, complete frame and check a 128 × 72 sRGB RGBA sample. Choose a check appropriate for the entry camera. For example, exclude a distant background and verify that the foreground contains recognizable detail. The helper reads back only this one sample. Always draw the final view on the presentation surface and wait for the GPU before revealing it.

Apply `confine([left, top, right, bottom], x, z, warningDistance)` after movement and collision. Use the returned coordinates and show a warning or an app link on `near` and `blocked`. This boundary controls navigation. Excluding the rest of the world from the published files controls transfer size.

Before starting a download, `preferStill(scene.budget, { connection, sample, budgetMs })` checks an optional data-saving hint and estimates the time to transfer the selected scene using a recent same-origin resource timing entry. A previously loaded cover can supply the sample. Cached replies and tiny measurements are ignored. Keep an explicit route to the live view for users who elect to wait. `canDrawPreview(navigator.gpu)` checks for a usable adapter before importing the renderer.

Use `Preparation` on its own for other long jobs. Call `next()` for each named phase, report measured work, yield between chunks and call `finish()` only when the result is usable. Phase weights estimate the overall fraction. `presentProgress` updates optional page elements and forwards the same record to hosts that implement `ThreeRT.loading`.

#### Share a selection

### Optional still views

A still can remain interactive while the visitor switches cameras or lighting. Prepare six square WebP images in
front, right, back, left, up and down order, starting at a level camera. Serve them from the same origin, or allow
CORS reads. An optional `variants` array on the media contains `{key, faces, pitch?}` entries. Each set of faces
gets immutable URLs and a byte count. Only request an alternative when the visitor selects it.

```ts
import { openPanorama } from "@threert/three/preview";

const still = await openPanorama(host, selected.faces, progress, signal);
// Changing the appearance keeps the angle, including any turns made during the request.
await still.replace(evening.faces, progress);
// Changing position resets to the chosen vertical angle.
await still.replace(detail.faces, progress, detail.pitch ?? 0);
```

Both calls reject on failure. The previous view stays interactive during replacement.
Use `still.cancel()` to stop a pending replacement. Abort the original signal to release all images and input
handlers. Projection uses a small WebGL 2 surface with a Canvas 2D fallback and does not require WebGPU.
The one-shot `panorama()` function retains its original signature.

### Publishing a bounded selection

Use `validatePreviews(scenes, limit)` from `@threert/three/preview/build` for a publisher's list of
`{ key, resources, budget, ... }`. Repeated resources must agree on bytes, codec and digest. The builder checks
the totals, safe names and per-scene limits. `publishPreviews({ root, prefix, source, scenes, limit, media, page })`
copies the selected .vgb files after verifying them, gives images immutable URLs and writes a default document
and one per key. `prefix` is a mount path such as `/try/`. Return the encoded poster and thumbnail in WebP, a
JPEG social card and optionally six WebP panorama faces from `media(scene)`. Return HTML from
`page(scene, selection)`. Escape authored strings in the template. Wrap the build in
`stagePreview(output, async root => { ... })` with a **dedicated output directory** to preserve the previous
site on failure.

```ts
import { choosePreview } from "@threert/three/preview";
const choice = await choosePreview({
  budget: selected.budget, limit, poster, panorama: selected.faces.length === 6,
  request: "auto", budgetMs: 35000, signal
});
if (choice.mode === "live") await startLive();
else showFallback(choice.mode, choice.canStart);
```

The page can offer a live button when `canStart` is true. An explicit `request: "live"` overrides
conservation. The budget and graphics probe still apply. Supply `supports` for another renderer or
`sample` to reuse a different first-paint request. There is no second speed test during play.

For links within the same site, call `rememberPoster(image)` on the first page and opt in to
`remember: true` in `choosePreview`. A cached image can then reuse a recent transfer measurement.
The hint contains the body size, duration and timestamp, expires after 90 seconds and is scoped to
the tab. A storage failure is harmless. No URL or image content is stored.

`loadingPanorama({ host, faces, signal, ready, onTurn })` can enable a draggable still while the live
scene is loading. The six faces are fetched only after a delay (900 ms by default). Use `needed` to
skip that work on a short load. The returned cleanup function releases the still. Keep the cover
visible until the live surface has drawn an accepted frame. Apply the yaw offset and pitch from
`onTurn` to the live camera so that the handoff preserves the direction of view.

In the publisher, `sliceMesh(record, data, { error, predict: true })` optionally writes a predictive
encoding for a fixed virtual-geometry cut. It reduces repeated values before compression while keeping
the selected triangles and decoded attributes unchanged. Ship a matching reader from
`@threert/three/virtual/slice` with those assets. Existing encodings remain readable and prediction is
off by default.

### Reusing public files across launches

An app can dedicate its private `ThreeRT.content` store to a bounded startup cache. Open it once and
pass only immutable public resources. Use a new generation whenever the same name can refer to
different bytes. Choose short ASCII identifiers made of letters, digits and `_./:-`. Do not include
passwords, signed links or user data. The caller supplies a validated source and the expected number
of bytes in the representation being stored. A compressed file can stay compressed.

```ts
import { openBlockCache } from "@threert/three/content";

const cache = await openBlockCache(ThreeRT.content, "gallery/7", 128 * 1024 * 1024);
const read = () => fetchCheckedTile(tile);
const data = await (cache ? cache.load(tile.id, tile.bytes, read) : read());
// End capture once the scene can be used. Further loads go straight to the source.
await cache?.close();
// On an explicit request to free space, call await cache?.clear().
```

Storage is optional. Unavailable storage, a foreign index or a host with no content support leaves
the ordinary reader in charge. The store verifies each block on read. A missing or damaged file
uses the source again. Network failures still reach the caller. Checkpoints retain completed work
across an interrupted load. `cache.bytes` counts the admitted payloads, `cache.reused` counts local reads.
Each key consumes its full size against the budget even when the store deduplicates identical blocks.
After the budget fills, new files pass through. A cache cannot guarantee offline availability.

Use one writer per application. Choose either this cache or the content library below for a given
store. An application managing installed packs should use the library.

For a startup sequence with many small reads, pass a fourth argument such as
`{ pageBytes: 2 * 1024 * 1024 }`. The writer combines payloads in arrival order up to that
size or the host's block limit. Larger payloads stay separate. `close()` saves the last partial
page. Only completed checkpoints survive an interrupted capture. Omitting the option keeps one
write per resource.

Choose a page size based on which resources the application reads together. A hit reads and verifies
the whole page, then gives the caller an independent slice. Up to 16 recently used pages can share
16 MiB of memory during capture. A damaged page refetches its members as requested. Existing
single-resource entries remain usable. Earlier SDKs skip a cache with grouped entries.

### Optional content groups

Use `@threert/three/content` with a host-provided `ThreeRT.content` to install independently versioned
data behind a small startup package. The application chooses the group and the transformation. Resolve
its identity, metadata, byte counts and SHA-256 digests from a trusted, pinned directory.

```ts
import { installGroup, library, removeGroup } from "@threert/three/content";
import { progressRange } from "@threert/three/preview";

const store = ThreeRT.content;
if (!store) return showLimitedView();
const { groups, status } = await library(store);
showInstalled(groups, status.bytes, status.limit);

// "revision" was verified against the signed-off application directory.
// Change the recipe when any input to the transform other than the block changes.
const result = await installGroup(store, {
  id: revision.id, version: revision.version, digest: revision.digest,
  recipe: "decoder-v1", sources: revision.blocks, data: revision.metadata
}, {
  async fetch({ sha256 }, signal) {
    const reply = await fetch(new URL("objects/" + sha256 + ".bin", location.href), { signal });
    if (!reply.ok) throw Error("Download failed");
    return new Uint8Array(await reply.arrayBuffer());
  },
  bake: (bytes, signal) => pool.prepare(bytes, signal),
  signal, downloads: 3, compilers: 2, pipeline: true, report: progressRange(onProgress, 0, 0.8)
});
await showInstalledGroup(result.installed, progressRange(onProgress, 0.8, 1));
```

With `pipeline: true`, a pure local transform can start on the first verified block while
other downloads continue. A bounded window holds at most six active tasks, with separate
limits on network and compiler concurrency. Each group of up to 32 blocks settles before
a checkpoint. The result always follows the declared source order. A block is kept on
disk until its output is saved. The previous installation stays readable until activation.

During this combined phase `completed` and `total` count blocks being prepared. The optional
`transfer` field reports `received` and `total` in verified network bytes, excluding cached data.
The bar uses the sum of verified download bytes and processed source bytes as a work estimate.
The remaining time estimate covers the current stage. Omit `pipeline` to
finish all downloads before starting the worker pool.

The fetch callback returns exactly one block. `bake` is an optional deterministic transform supplied
by the application. Keep expensive work in a worker. Each concurrency option is 1–4. The installer
checks existing outputs, reuses verified blocks across groups with the same recipe and checkpoints
prepared work in batches. Cancelling leaves the previous version playable. Retrying continues with
verified work. The counters `received`, `reused` and `prepared` cover content blocks only. The
application handles the directory and metadata requests.

Read `installed.outputs` with `store.read` in source order. Retry the same installation to repair missing
or damaged blocks. Reusing a version with a different digest or downgrading a group is rejected.
`removeGroup(store, id)` removes one installation and retains shared blocks. `removeGroup(store)`
discards unfinished work while keeping installed groups.

### Reading while the scene is shown

`@threert/three/streaming` is how a scene takes in what comes near, with the means of the host it runs on:

```ts
import { openFile, ShapeStream, RayGroup } from "@threert/three/streaming";

const city = openFile("city.bin");
const mesh = new THREE.Mesh(store.geometry(record, city, proxy), material); // as above, `read` being the file

const shapes = new ShapeStream(renderer), shells = new RayGroup(material); // what rays alone meet
scene.add(shells);
const shell = shells.place(await shapes.load(city, shape), matrix);
shell.met = true; // once what it stands for is shown

shapes.update(); // once a frame
```

- **In a browser** `openFile` asks for byte ranges with `fetch`. Script unpacks what arrives, within `budgetMs` of each frame, and `writeBuffer` copies it.
- **In a client with `ThreeRT.capabilities.streaming` `"direct"`** threads of the host read and unpack the same bytes, and script only names the places they are copied to. A frame can then take in several times as much (`store.directMiB`, 4 times `uploadMiB` unless given), and the store's unpacking costs script nothing.
- **What a host cannot do is done the other way**, request by request: a file from a server, a failed read. Nothing in the application depends on which it was.
- **`RayGroup`** holds hundreds of shapes with one material as one object. `place` prepares all that rays need of a shape, and no ray meets it until `met` is set, so what belongs together appears in one frame.

## Usage

```ts
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { PathTracedRenderer, PMREMGenerator } from "@threert/three/path";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping; // as with three.js: none unless one is set
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
const pmrem = new PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment()).texture;
pmrem.dispose();

const camera = new THREE.PerspectiveCamera(40, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0, 1.4, 4.2);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.8, 0);

const gltf = await new GLTFLoader().loadAsync("DamagedHelmet.glb");
scene.add(gltf.scene);

renderer.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
});
```

## The picture's look

By default the picture is what three.js's own renderers show of the same light: `renderer.toneMapping`, read every
frame and to three.js's definitions (`NoToneMapping` as there by default, `LinearToneMapping`, `ReinhardToneMapping`,
`CineonToneMapping`, `ACESFilmicToneMapping`, `AgXToneMapping`, `NeutralToneMapping`), `renderer.toneMappingExposure`
with a tone mapping and not without one, sRGB output, no bloom and no vignette. An application moved here from
`WebGLRenderer` or `WebGPURenderer` keeps the look it set there.

```ts
renderer.toneMapping = THREE.AgXToneMapping;   // as in three.js
renderer.toneMappingExposure = 1.2;

// Lens effects are the engine's, asked for by the preset's settings:
new PathTracedRenderer({ presetOverrides: { post: { bloom: { intensity: 0.4 }, vignette: 0.3 } } });

// The engine's own film look (its filmic tone curve, bloom, a vignette), as its presets have it:
new PathTracedRenderer({ look: "preset" });
```

With `look: "preset"` the post chain is the preset's as it is: `toneMapping` is not read, and `toneMappingExposure`
is the exposure. Not carried: `CustomToneMapping` (a GLSL function of the application's: drawn as none, said once),
and `outputColorSpace` other than sRGB. A material's `toneMapped: false` keeps what it shows out of the exposure;
the tone mapping is of the whole picture, so with one other than none (or linear) it is still applied to it.

## Supported Three.js Surface

- **Scene graph & transforms**: `THREE.Scene`, `Group`, `Object3D`, `visible` culling, incremental add/remove/reparent diffing, arbitrary `matrixWorld` transforms (including non-uniform parent scale + child rotation shear via native `4×4` affine matrices).
- **Meshes & deformation**:
  - `THREE.Mesh` (`BufferGeometry`, indexed & non-indexed, `InterleavedBufferAttribute`, multi-material `geometry.groups`, `vertexColors`, auto smooth/flat normals).
  - `THREE.InstancedMesh` (`instanceMatrix` + optional `instanceColor`).
  - `THREE.SkinnedMesh` + `THREE.Skeleton` + `THREE.AnimationMixer` (real-time linear-blend skinning streamed to in-place dynamic BLAS rebuilds).
  - Morph targets (`morphAttributes.position`, `morphAttributes.normal`, `morphTargetInfluences`).
  - `THREE.Points` (`PointsMaterial`: `size`, `sizeAttenuation`, `color`, `map`, `vertexColors`, `opacity` / `transparent`, `alphaTest`; the geometry's index and `drawRange`), a quad each point of three.js's size, and a `PointsNodeMaterial`'s nodes on a `Points`, a sprite, a mesh or an instanced mesh. See [Points](#points).
  - `THREE.Line` / `LineSegments` / `LineLoop` (`LineBasicMaterial`, `LineDashedMaterial`), one pixel of the picture wide as three.js draws them: `color`, `vertexColors`, dashes, `opacity` / `transparent`; the geometry's index and `drawRange`. See [Thin lines](#thin-lines).
  - Fat lines, `LineSegments2` / `Line2` / `Wireframe` (examples/jsm/lines) with a `LineMaterial` or a `Line2NodeMaterial`: `linewidth` in pixels or in the world's units, round ends and joints, dashes, each end's colour. See [Fat lines](#fat-lines).
  - `THREE.Sprite` (`SpriteMaterial`: `color`, `map`, `opacity` / `transparent`, `alphaTest`, `rotation`, `sizeAttenuation`; the sprite's `center`, its world position and scale), and a `SpriteNodeMaterial`'s quads on a sprite, a mesh or an instanced mesh, placed by its `positionNode`, `scaleNode` and `rotationNode` and drawn `count` times. See [Sprites](#sprites).
- **Materials & textures**:
  - `MeshStandardMaterial` & `MeshPhysicalMaterial` (`color`, `roughness`, `metalness`, `ior`, `transmission`, `opacity`/`transparent`, `alphaTest`, `clearcoat`, `clearcoatRoughness`, `sheen`, `sheenColor`, `sheenRoughness`, `emissive`, `emissiveIntensity`, `side`, `flatShading`, and `map` / `normalMap` / `roughnessMap` / `metalnessMap` / `aoMap` / `emissiveMap` + UV `offset`/`repeat`/`rotation`).
  - `MeshBasicMaterial`, `MeshLambertMaterial`, `MeshPhongMaterial`, `MeshToonMaterial` gracefully mapped to physical equivalents.
  - `THREE.Texture` (`TextureLoader`, `ImageBitmapLoader`, embedded glTF blobs), `THREE.CanvasTexture` (zero-copy `threert-canvas2d` upload and live in-place GPU `StreamTexture` updates on `needsUpdate = true`), and `THREE.DataTexture` (`UnsignedByteType`, `FloatType` RGBA32F/RGB32F, `HalfFloatType` RGBA16F/RGB16F).
- **Lights, environments & fog**:
  - `DirectionalLight` (with `target`), `PointLight`, `SpotLight` (with `target`, `angle`, `penumbra`), `RectAreaLight`, `AmbientLight`, `HemisphereLight`. Point and spot lights fall off as in Three.js (`decay`, `distance`, `penumbra`). Shadows need a size: `light.userData.radius` in world units (0.025 without one), for a `DirectionalLight` `light.userData.angularDiameter` in degrees (0.5357, the sun).
  - Equirectangular HDRI environments (`HDRLoader`, `EXRLoader`, `PMREMGenerator.fromEquirectangular`, `PMREMGenerator.fromScene(new RoomEnvironment())`), `scene.background`, `scene.backgroundIntensity`, `scene.environmentIntensity`, `scene.environmentRotation`.
  - `THREE.Fog` and `THREE.FogExp2`.
- **Cameras**: `THREE.PerspectiveCamera` (`fov`, `aspect`, `near`, `far`, physical vertical aperture).

## Sprites

A sprite is a quad in the plane of the view, as three.js draws it: at the object's world position, of the size its world scale says (with `sizeAttenuation: false`, a size on screen), turned by the material's `rotation` about its `center`, showing the material's colour and map lit by nothing. A sprite whose material is `transparent` (three.js's default for `SpriteMaterial`) is blended over what is behind it; with `transparent: false`, or cut out by `alphaTest`, it is a surface of the scene as a mesh is, seen in reflections too.

The sprites of one material are one particle system of the engine, which places their quads on the GPU every frame; a sprite is a row of that system's data. So:

- A sprite that moves, turns, changes size or is hidden costs its row, written in place. So does one that comes or goes while its material's system has room.
- The first sprite of a material, and a system that outgrows its room (16 sprites at first, doubling), build the scene again once. A system stays, hidden, when its last sprite goes.
- Rays other than the camera's see the quads as they face the camera.

Not drawn of a sprite: `alphaMap`, `depthTest: false` (a sprite is in the scene's depth, as everything is) and `depthWrite` (blended quads are composed by their depth; none hides another). `renderer.pick()` returns the point of a sprite it hits, without the object.

### Quads placed by nodes

A `SpriteNodeMaterial` says where its quads are: `positionNode` (in the object's space), `scaleNode` (times the object's world scale) and `rotationNode` (the material's `rotation` without one). three.js draws such an object as many times as its `count` says (a sprite's, a mesh's, an instanced mesh's; an `InstancedBufferGeometry`'s `instanceCount`), each time a quad in the plane of the view. Here those nodes are compiled into a particle function of the engine (with `@threert/three/tsl`): the object is a particle system of its own, a quad an instance, placed on the GPU every frame.

```ts
const sparks = new THREE.SpriteNodeMaterial({ transparent: false, alphaTest: 0.5 });
const lifetime = range(0.4, 1);                                  // a value of each instance
const life = time.mul(lifetime).mod(1).div(lifetime);
sparks.positionNode = range(new THREE.Vector3(-1, 2, -1), new THREE.Vector3(1, 4, 1)).mul(life);
sparks.scaleNode = range(0.05, 0.2);
sparks.colorNode = vec4(mix(color(0xffc020), color(0x2060ff), life), 1);
const fountain = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sparks);
fountain.count = 300;
```

- **What the nodes read.** `instanceIndex`; attributes that are a value of each instance (`instancedBufferAttribute(...)`, or an `InstancedBufferAttribute` of the geometry by name), up to 8 vec4 an instance; `range()`; `time`; uniforms; the object's `modelWorldMatrix`; the camera; and a value of each object (`userData(...)`, a uniform with `onObjectUpdate`). Each object's system has its own parameters, so the sprites of one material can each be turned and tinted by their own `userData`.
- **What the surface reads of them.** What `colorNode` and `opacityNode` read of an instance or of the object is carried to the hit by the particle function: up to four floats a quad (a colour takes three, `range()` two for the object's seed).
- **The quad.** A sprite's is one unit, held at its `center`. A mesh's is its geometry's extent in x and y, about the geometry's origin; an instanced mesh's instance matrices are not read, as three.js's sprite does not read them. A sprite casts no shadow, as in three.js; a mesh of quads does where its `castShadow` is set.
- **What a change costs.** A uniform, a changed `userData`, the object's own movement and an attribute (`needsUpdate`) are sent in place. A new object of quads, and a change of its `count`, build the scene again once.
- **One object or many.** A sprite whose material's nodes place nothing and read nothing of the object is a row of its material's system, as above. Every other object is a system of its own: many quads are one object with a `count` and attributes, not many sprites.
- **Not compiled.** In a placement slot, a value of each corner (`positionLocal`, `uv()`: the function places a quad whole) and a texture: the quads are placed without that slot, and the renderer says so. A geometry that is not a quad is drawn as the quad of its extent. Storage buffers written by a compute pass are not read. A `PointsNodeMaterial`'s quads have a size in pixels: see [Points](#points).

## Points

A point is a square in the plane of the view, of the size three.js gives it:

- `size` is in the renderer's logical pixels (`renderer.getSize()`, whatever the pixel ratio and whatever resolution is traced).
- With `sizeAttenuation` (the default) under a perspective camera it is `size` times half the renderer's height over the point's depth, as three.js's `WebGLRenderer` has it: a point then spans `size` times the tangent of half the camera's `fov` in the world, at any distance. An orthographic camera attenuates nothing.
- The object's matrix says where its points are, not how large they are.

A `THREE.Points` is one particle system of the engine, a particle each vertex (each entry of the geometry's index where it has one), which places the squares on the GPU every frame. A `PointsMaterial` shows its `color` and `map` lit by nothing, times each point's own colour with `vertexColors` (and its alpha where the geometry's colours have four numbers); a `transparent` one is blended over what is behind it, any other is a surface of the scene, cut out by `alphaTest`, that casts a shadow where the object's `castShadow` is set.

- **What a change costs.** Points that move or change colour (`needsUpdate` on `position` or `color`) send the system's rows, in place. The geometry's `drawRange`, the material's `size` and `sizeAttenuation`, the renderer's size and the camera's projection are the particle function's parameters, in place too. A new `Points`, and one whose geometry gets another number of vertices, build the scene again once.
- **What a frame costs.** The squares are placed, and their acceleration structure built, every frame, because they follow the camera. On an Apple M4 at 1280 x 720: 100 000 points take 1.3 ms to place and 8.7 ms to build, a million 14 ms and 88 ms. A cloud of a million points is not a real-time one here.
- Rays other than the camera's see the squares as they face the camera.

Not drawn of a `Points`: `alphaMap`, `depthTest: false` and `depthWrite` (as of a [sprite](#sprites)), morph targets, and a second material (the first is used). Blended points are blended in linear light, as three.js's `WebGPURenderer` blends; its `WebGLRenderer` blends the display's values, so points of a low opacity look darker there.

### A points node material

A `PointsNodeMaterial` is compiled as a [sprite node material](#quads-placed-by-nodes) is (with `@threert/three/tsl`), with a point's size in place of a sprite's scale: `sizeNode` (the material's `size` without one) times `scaleNode`, in pixels, attenuated as above. `rotationNode` turns the square's corners before they are sized, as three.js has it: a point made wide by its `scaleNode` stays wide however it is turned. The material's `rotation`, the object's scale and a sprite's `center` are not a point's.

- **On a `THREE.Points`**, a quad is a vertex: it is where its `position` is unless a `positionNode` says (which reads `positionLocal`), every attribute of the geometry is a value of each point (`attribute("scale", "float")`, `vertexColor()`), and the points drawn are the geometry's `drawRange`. At the surface `positionLocal` and `positionWorld` are the point's own place, the same all over its square; a colour node is multiplied by the vertex's colour on a material with `vertexColors`. A material none of whose nodes is compiled is read as a `PointsMaterial`.
- **On a sprite, a mesh or an instanced mesh** it is three.js's way to points of a size with its WebGPU backend: the object is drawn `count` times, a quad each time, placed by `positionNode` (see [Quads placed by nodes](#quads-placed-by-nodes)). A mesh's quad is its geometry's extent, in units of the point's size.

three.js's `WebGPURenderer` draws a `THREE.Points` one pixel wide whatever its material says, since WebGPU has no points of a size. Here a `Points` has its `size` and `sizeNode` with either kind of material, as three.js's `WebGLRenderer` gives a `PointsMaterial` its `size`.

## Thin lines

`THREE.Line`, `LineSegments` and `LineLoop` are drawn as three.js's renderers draw them: one pixel of the picture wide (a pixel of the renderer's size times its pixel ratio), near or far, whatever the material's `linewidth` says. three.js does not read it either; a line of a width is a [fat line](#fat-lines). three.js's helpers are such lines (`GridHelper`, `AxesHelper`, `BoxHelper`, `CameraHelper`, `SkeletonHelper`), and so they show here as they do there.

- **The segments** are between the entries of the geometry's index, or its vertices: each to the next (`Line`), two by two (`LineSegments`), each to the next and the last to the first (`LineLoop`); of the geometry's `drawRange`, as three.js draws it.
- **The material**: `color`, `opacity` / `transparent`, and `vertexColors` (the geometry's `color`, from one end of a segment to the other). A `LineDashedMaterial` is dashed by the geometry's `lineDistance` (`computeLineDistances()`) with its `scale`, `dashSize` and `gapSize`; without the distances the line is whole, as in three.js. Lit by nothing; a `transparent` one is blended over what is behind it, any other is a surface of the scene that casts a shadow where the object's `castShadow` is set.
- **What a change costs.** Vertices that move, other colours or distances (`needsUpdate` on the attributes) send the object's rows, in place. The `drawRange`, the renderer's size and pixel ratio and the camera's projection are parameters, in place too (a `LineLoop`'s range, and a `LineSegments`' that starts at an odd entry, send the rows as well: other segments). A new line, and one whose geometry gets another number of vertices, build the scene again once.

They are the same particle system as a fat line of a width in pixels: a quad each segment, placed every frame where the segment is on the screen. So rays other than the camera's see them as their quads face the camera, and at a render scale below 1 a line is narrower than a traced pixel: how whole it is drawn there is the reconstruction's doing.

Not drawn of a thin line: a node material's nodes (`LineBasicNodeMaterial`, `LineDashedNodeMaterial`: `colorNode`, `opacityNode` and the others): the material is drawn by its properties, and the renderer says so once. `linewidth`. Any material of an array but the first.

## Fat lines

three.js's lines of a width (`LineSegments2`, `Line2`, `Wireframe`: a mesh whose geometry is a `LineSegmentsGeometry`) are drawn as three.js draws them, by what their material says: `color`, `linewidth`, `worldUnits`, `dashed`, `dashSize`, `gapSize`, `dashScale` (`scale` on a `Line2NodeMaterial`), `dashOffset`, `vertexColors`, `opacity` / `transparent`; and the geometry's `instanceCount`, the segments drawn. Lit by nothing; a `transparent` one is blended over what is behind it, any other is a surface of the scene that casts a shadow where the object's `castShadow` is set.

- **A width in pixels** (the default) is in the renderer's logical pixels, whatever the pixel ratio and whatever resolution is traced. A segment is every pixel within half the width of it, so its ends are round and the segments of a `Line2` meet in a round joint. It is as wide at its far end as at its near one. A dashed line has no round ends: its dashes are cut square. A segment that reaches behind the camera is drawn as far as the near plane.
- **A width in the world's units** (`worldUnits: true`) is the same from anywhere, and not the object's scale. Each segment is a round tube with half a ball at each end, geometry that stands in the scene: rays other than the camera's see it as it is. A dashed one is, as three.js draws it, a flat band with square ends that faces the view.
- **Each end's colour** (`vertexColors`, the geometry's `setColors`): a `LineMaterial` goes from one to the other along the segment, a `Line2NodeMaterial` shows each over its half, which is how three.js's two renderers draw the same geometry.

The segments of an object are one particle system of the engine, a quad each that is placed on the GPU every frame where the segment is on the screen and cut to its outline where it is shaded. The tubes of a width in the world's units are a mesh: 144 triangles a segment.

- **What a change costs.** Segments that move, or other colours or distances along the line (`needsUpdate` on the geometry's attributes), send the system's rows, in place. `linewidth`, `instanceCount`, the dashes (`dashSize`, `gapSize`, `dashScale`, `dashOffset`), the renderer's size and the camera's projection are parameters, in place too: dashes that run along a line cost a material's parameters a frame. A new line, and one whose geometry gets another number of segments, build the scene again once. Tubes are made again, in place, when their segments, the number drawn, the width, the colours or the object's scale change.
- **What a frame costs.** On an Apple M4 at 1280 x 720, in a scene that takes 17 ms a frame without them: 10 000 segments 3 pixels wide add 4 ms, 100 000 add 46 ms; 10 000 tubes add 17 ms, 100 000 (14 million triangles, 6 s to make) 48 ms. Lines by the hundred thousand are not real-time ones here.
- Rays other than the camera's see a width in pixels as its quads face the camera.

Not drawn of a fat line: a `Line2NodeMaterial`'s nodes (`colorNode`, `offsetNode`, `dashScaleNode`, `dashSizeNode`, `gapSizeNode` and the others): the material is drawn by its properties, and the renderer says so once. `alphaToCoverage`, and `resolution` (the renderer's size is what counts). Lines that blend are blended in linear light, each over what is behind it: three.js's `WebGLRenderer` blends the display's values, and its `WebGPURenderer` does not blend a line over another segment of the same object.

`THREE.Line`, `LineSegments` and `LineLoop` are not these: [thin lines](#thin-lines), a pixel wide.

## Path-Tracing Addons

`@threert/three` exports optional path-tracer-native extensions that compose directly into a standard `THREE.Scene`:

- **`ThreeRTSkyAtmosphere`**: physical Rayleigh/Mie sky atmosphere driven by a `THREE.DirectionalLight` sun (`scene.add(new ThreeRTSkyAtmosphere({ sun }))`).
- **`ThreeRTVolume`**: heterogeneous / homogeneous participating media (`box` or `sphere` bounds, extinction, albedo, phase `g`, temperature emission).
- **`attachMaterialFunction(material, { name, code, params, textures })`**: attach a custom WGSL surface shader function (`i: MatIn, m: Material -> o: MatOut`) evaluated at ray hits on any `THREE.Material`.
- **`renderer.pick(u, v)`**: hardware BVH ray query returning the hit `THREE.Object3D`, world point, normal, and distance.
- **`renderer.setRendering(request)` / `renderer.getRenderingStatus()`**: the live view's settings, as the engine takes them: `quality` (`"auto"`, a tier such as `"balanced"`, or a render scale as a number: `0.5`), `reconstruction` (`"builtin"`, `"metalfx-denoised"`, `"dlss-rr"`, ..., or a list in order of preference), `frameGeneration` (`"off"`, `"auto"`, `"2x"`), `latency` (`"off"`, `"auto"`, `"on"`). The status says what the last frame ran and why not the rest.

## Node Materials (TSL) and WGSL

A three.js node material's surface slots are compiled into a material function, which the path tracer runs at every
ray hit. An application with node materials takes its renderer from `@threert/three/tsl`, the way three.js has its
node materials and their renderer in `three/webgpu`:

```ts
import * as THREE from "three/webgpu";
import { texture, uv, time, vec2, uniform, wgslFn, positionWorld, float, mix } from "three/tsl";
import { PathTracedRenderer } from "@threert/three/tsl";   // in place of THREE.WebGPURenderer

const renderer = new PathTracedRenderer();

const speed = uniform(0.1);
const sign = new THREE.MeshStandardNodeMaterial();
sign.colorNode = texture(map, uv().add(vec2(time.mul(speed), 0)));       // a scrolling picture

const stripes = wgslFn(`fn stripes(p: vec3<f32>, k: f32) -> f32 { return step(0.5, fract(p.y * k)); }`);
const wall = new THREE.MeshStandardNodeMaterial();
wall.roughnessNode = mix(float(0.8), float(0.15), stripes({ p: positionWorld, k: float(4) }));   // WGSL by hand

speed.value = 0.25;   // a uniform's change is sent as a parameter: nothing is compiled again
```

It is the same renderer as `@threert/three`'s, with the compiler; that one goes without, so an application of
standard materials does not load three.js's node system (433 KiB of 785, minified, in a one-box scene). The compiler
can also be given by hand: `new PathTracedRenderer({ nodeMaterials: compileNodeMaterial })`.

The same materials draw in three.js's own `WebGPURenderer`, so one scene can be previewed by a rasterizer and path
traced here. Custom shading is TSL and WGSL only: GLSL (`ShaderMaterial`, `RawShaderMaterial`, `onBeforeCompile`) is
not translated.

What is compiled is what says what the surface is; the lighting is the path tracer's:

| | |
|---|---|
| Slots compiled | `colorNode` (and its alpha), `opacityNode`, `roughnessNode`, `metalnessNode`, `emissiveNode`, `normalNode` |
| `positionNode` | the mesh's vertices moved in the mesh's own space, by a vertex function of the engine's skinning pass: the moved shape is what rays hit, so it casts and takes shadows and is seen in reflections. From `positionLocal`, `normalLocal`, `uv()`, `time`, uniforms and the nodes above without textures. On a plain mesh only: an instanced, skinned or morphed mesh and lines are drawn where their geometry is (the renderer says so once); of a sprite or points node material it is where each quad is ([Sprites](#quads-placed-by-nodes), [Points](#a-points-node-material)). The normals stay the geometry's, as in three.js |
| Materials that show a colour | an unlit type (`MeshBasicNodeMaterial`, and the points and line types) shows its `colorNode`; any material with a `fragmentNode` or an `outputNode` shows that. They are the engine's unlit material: seen by the camera and in mirrors, lit by nothing, lighting nothing. An `outputNode` made from the lit colour (`output`) cannot be compiled |
| Inputs at a hit | `positionWorld`, `normalWorld` / `normalView`, `positionViewDirection`, tangents, `uv()`, `time`, `cameraPosition`; the object's own space: `positionLocal`, `normalLocal`, `modelWorldMatrix`, `modelWorldMatrixInverse`, `modelNormalMatrix`, `modelPosition`, `modelScale` (an instanced mesh's copies are in the mesh's space, as in three.js); `instanceIndex`; the geometry's vertex colours (`vertexColor()`, `attribute("color")`; a colour node is multiplied by them on a material with `vertexColors`, as in three.js); on an instanced mesh, the attributes that are a value of each instance (`InstancedBufferAttribute`, read by name: `attribute("paint", "vec3")`), up to four floats an instance |
| Nodes | math, `Fn` with `Loop` and `If`, `wgslFn`, MaterialX noise (`mx_*`), `texture()` with its repeat and offset, `normalMap()`, `matcapUV`, uniforms of float / integer / vector / colour / matrix type, and what three.js keeps of the material itself (`materialColor`, `materialRotation`, ...) |
| Limits | 32 parameter floats (a matrix uniform takes a vec4 a column) and 8 textures a material |
| Close, not the same | view space has the world's axes: products of two directions (a Fresnel term, a matcap) are what they were, `positionView.z` is not depth; an explicit mip level or texture gradient becomes the ray's own mip |
| Left to the standard material | a slot that reads screen space (`screenUV`, `dFdx` / `fwidth`), a vertex attribute other than position, normal, uv and colour (`uv(1)`, custom attributes of each vertex), a fifth float of per-instance attributes (or any, on a mesh with `userData.instanceCustomData` of its own), the matrix made with the camera's (`modelViewMatrix`), a cube texture; a value of each object on a mesh (`userData(...)`, `range()`, a uniform with `onObjectUpdate`: a material's parameters are the material's, one set for every object it is on; quads that face the view have their own, see [Sprites](#quads-placed-by-nodes)) and an attribute given as a buffer (`bufferAttribute`; `instancedBufferAttribute` is read on such quads); `vertexNode`, `lightsNode`, `envNode`, `aoNode`, `backdropNode`; a `positionNode` that reads the mesh's place in the world or a texture; and a material type's other slots (the physical material's `clearcoatNode`) |

A slot that cannot be compiled does not stop the others: the standard material shows in its place, the renderer warns
once with what the slot needed, and `renderer.getNodeMaterialReport(material)` returns `{ used, dropped, approximations }`.
Nothing is put in its place for the application: what the path tracer is to have there is the material's to say
(`rayTraced`, below), and the warning names it where it is what the slot's nodes read (`dropped[].alternative`).
A node material is compiled when it is first drawn and again when `material.needsUpdate` is set; materials with the
same nodes share one function. Where `emissiveNode` is set the material's own `emissive` colour is not used, as in
three.js. The compiler targets three.js r188 (its `overrideNodes` and `inlineVaryings` context).

### A node of the path tracer's own: `rayTraced`

Where a rasterizer evaluates a material there is a pixel: the scene's depth and colour behind it, derivatives across
the screen. A ray's hit has none of them. A material says itself what the path tracer has instead:

```ts
import { rayTraced } from "@threert/three/nodes";

// Foam where the water is shallow: from the scene's depth in a rasterizer (viewportDepthTexture()), from the height
// of the shore under the path tracer.
water.colorNode = mix(deep, white, rayTraced(foamFromSceneDepth, foamFromHeight));
```

`rayTraced(raster, traced)` is its first node in three.js's own renderers and its second under `PathTracedRenderer`.
Which one is decided when the material is compiled, as Unreal's `RayTracingQualitySwitchReplace` and Unity's
Raytracing Quality keyword are, so the node not taken is not built: it costs nothing, and no slot is left to the
standard material for what it reads. Both nodes are needed, of the same type; it goes anywhere in any slot, a
`positionNode` included. It is also how a material is made cheaper where every bounce of a path runs it.

`@threert/three/nodes` loads three.js's node system and nothing of this renderer: an application imports it in a
browser preview as it is. The fact the node reads is the builder's, `isRayTraced`, true where a material is compiled
for the hits of rays; a function of the application's own can read it too:
`Fn(([a, b], builder) => (builder.isRayTraced === true ? b : a))`.

## Architectural Boundaries

Because `PathTracedRenderer` evaluates global illumination over a unified hardware ray-tracing BVH rather than a rasterization draw-call pipeline:

- Raster vertex/fragment shaders (`THREE.ShaderMaterial`, `THREE.RawShaderMaterial`, `onBeforeCompile`) are not executed. Custom shading is a node material (TSL, with `wgslFn` for WGSL by hand), whose surface slots are compiled into a material function ([above](#node-materials-tsl-and-wgsl)), or `attachMaterialFunction()` for a function written for the path tracer alone.
- Multi-pass offscreen raster ping-pong targets (`THREE.WebGLRenderTarget` screen-space reflection/refraction/shadow-map passes) are unnecessary and treated as no-ops because shadows, reflections, refractions, and indirect bounce lighting are solved natively by the path tracer.
- `THREE.OrthographicCamera` approximates projection via narrow-FOV perspective framing until dedicated orthographic primary ray generation is enabled.
