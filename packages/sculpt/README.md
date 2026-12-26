# @threert/sculpt

Sculpt solids in code for three.js: primitives, smooth booleans, repeats, bends, brush strokes and noise, meshed with sharp edges where the solid has them.

A part is a signed distance field. It is compiled to one JavaScript function and meshed by dual contouring, so a rounded edge is really round, a cut has a clean rim, and a blend between two solids has no seam. Neither a browser nor a GPU is needed: parts are made in Node when a game is built, or in a worker while it runs.

## Example

```ts
import { box, cylinder, mesh, ready, blend, fractal } from "@threert/sculpt";

await ready;
// A stone bollard: a column that grows out of its foot, a groove round its neck, worn all over.
const bollard = blend(0.03,
    box(0.34, 0.12, 0.34, 0.02).at(0, 0.06, 0),
    cylinder(0.11, 0.8, { r: 0.03 }).at(0, 0.5, 0))
  .cut(cylinder(0.13, 0.03).cut(cylinder(0.1, 0.04)).at(0, 0.75, 0), 0.005)
  .displace((x, y, z) => 0.004 * fractal(x * 14, y * 14, z * 14), 0.004)
  .paint(1);

const m = mesh(bollard, { cell: 0.005 }); // position, normal, index, paint, cavity, edge
```

`position`, `normal` and `index` go into a `THREE.BufferGeometry` as they are.

## What there is

| | |
|---|---|
| Solids | `box` (rounded if given a radius), `sphere`, `ellipsoid`, `cylinder` (also a cone), `torus`, `tube` along points, `below` a plane, `custom` distance functions |
| Outlines | `rect`, `circle`, `polygon` with holes; `.extrude(depth, { r })`, `.revolve()`, `.round(r)`, `.outline(t)` |
| Booleans | `union`, `blend(k, …)`, `.cut(tool, k)`, `.and(other, k)`. `k` is the size of the fillet, or `{ k, shape: "chamfer" }` |
| Placing | `.at`, `.turn`, `.scale`, `.mirror`, `.repeat`, `.around` |
| Sculpting | `.stroke(path, { radius, depth })` raises or carves along a line, `.displace` and `.warp` take any function, `.twist`, `.bend`, `.grow`, `.shell` |
| Noise | `noise`, `fractal`, `cells` |
| Mouldings | `rail` rounds the corners of a path, `sweep(path, section)` draws a section along it: cornices, kerbs, frames, pipes |

- **Paint** is kept through booleans: `.paint(id)` on a part ends up on the vertices that lie on it, and what a tool cuts can show the tool's paint.
- **`cavity` and `edge`** say for each vertex how enclosed it is and how exposed. Dirt goes into the one, worn paint on the other.
- **Repeats cost nothing.** `.repeat("x", 0.06, 400)` is folded space, not 400 solids.
- **`cell`** is the distance between samples. Flat faces are merged afterwards (`error`), so a small cell costs time and not triangles.

For meshes with millions of triangles, hand the result to [`@threert/three/virtual`](../three/README.md#virtual-geometry).
