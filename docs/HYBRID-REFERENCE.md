# Hybrid rendering: status and reason values

What `renderer.getHybridStats()`, `pass.stats` and the compatibility report say. How to use the pass is in
[webgpu/HYBRID.md](../webgpu/HYBRID.md). Types: [hybrid/settings/options.ts](../packages/three/src/hybrid/settings/options.ts).

## `rasterReason`: the whole view was drawn without ray tracing

| Value | Meaning |
| --- | --- |
| `disabled` | Tracing is switched off. |
| `ray-query-unavailable` | The device has no hardware ray queries. |
| `native-library` | The host's shader library is older than the script. Rebuild without `--js-only`. |
| `multiple-render-targets` | The target and the MRT graph do not both have an `output` attachment. |
| `depth-mode` | Logarithmic or reversed depth. |
| `override-material`, `drawing-pipeline`, `render-hook` | `scene.overrideMaterial`, a custom drawing pipeline or a custom render-object function controls the draws. |
| `scissor`, `viewport`, `target`, `camera` | The view is partial, or its target or camera is not supported. |
| `no-geometry`, `no-effects` | Nothing to trace, or every traced effect is off. |
| `storage-limit` | The view needs more storage buffers, or larger ones, than the device binds. Turn off diagnostic counters, or reduce per-material light lists, geometry or instances. |
| `shadow-layers` | More distinct combinations of shadow-camera layers than the pass supports. |
| `pipeline-compiling` | No compatible pipeline is ready yet. The view is traced once it is. |
| `pipeline-error` | Compilation failed. Call `compileAsync` to try again. |

## Other reasons

| Field | Values |
| --- | --- |
| `radianceCacheReason` | `temporal-required`: the cache needs a temporal or joint denoiser. `storage-limit`: no binding or buffer room. |
| `screenProbesReason` | `joint-denoiser`: the display provider denoises rays traced at full rate. `radiance-cache`: the probes need the radiance cache, and it is not running. `storage-limit`: no binding or buffer room. Each receiver traces its own diffuse rays. |
| `reflectionGuideReason` | `attachment-limit`, `texture-limit`: reflections use geometric normals and scalar roughness. |
| `reflectionHistoryReason` | `history-reset`, `missing-color`, `medium`, `previous-medium`: the last frame's color cannot be reused. Hardware reflections and temporal denoising still run. |

## `reflectionInput`: what a camera reflection reads from a material

| Value | Meaning |
| --- | --- |
| `surface` | Maps and supported nodes, per pixel. |
| `scalar` | The geometric normal and the material's roughness. |
| `zero` | Roughness is exactly 1 with no clearcoat, so adaptive sampling can skip the reflection. |
| `fallback` | The material cannot be repeated safely in the prepass, so scalar inputs are used. |
| `none` | The application controls this material's output or environment, so no reflection is added. |

## Coverage colors

`--analyze` and `setDiagnostics("coverage")` color each draw.

| Color | Meaning | Check |
| --- | --- | --- |
| Red | Needs attention | The view fell back, or geometry or a whole node graph is unavailable. |
| Yellow | Partly approximated | `issues` names the slot and the missing input. |
| Orange | Raster only | Whether the object should cast shadows or appear in reflections. |
| Blue | Composited separately | Whether particles, rain or UI should stay separate. |
| Green | Covered | No known gap. Still check reflections and motion by eye. |
