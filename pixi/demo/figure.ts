// The bunny sprite as a solid: each of its pixels a column of cubes, deeper towards the middle, and only the faces
// that air touches, so that it is one closed body and glass of it refracts as one.

import { Geometry3D } from "@pixi/3d";
import { BUNNY, BUNNY_COLORS } from "./bunny.ts";

/**
 * `height` in metres; `rounds`: over how many pixels from its outline the figure thickens (1: a slab, as cut crystal
 * is; 5: a toy); `colored`: with the sprite's colours at its vertices.
 */
export function bunnyFigure(height: number, rounds: number, colored: boolean): Geometry3D {
  const rows = BUNNY.length;
  const columns = BUNNY[0]!.length;
  const s = height / rows;
  const solid = (x: number, y: number) => (BUNNY[y]?.[x] ?? ".") !== ".";
  // How far a pixel lies from the outline, by rings.
  const depth = (x: number, y: number): number => {
    if (!solid(x, y)) return 0;
    let ring = 1;
    while (ring < rounds) {
      for (let dy = -ring; dy <= ring; dy++) {
        for (let dx = -ring; dx <= ring; dx++) if (Math.abs(dx) + Math.abs(dy) <= ring && !solid(x + dx, y + dy)) return ring;
      }
      ring++;
    }
    return ring;
  };
  const half: number[][] = BUNNY.map((_, y) => Array.from({ length: columns }, (_, x) => (solid(x, y) ? Math.max(3, 1 + depth(x, y)) : 0)));
  const filled = (x: number, y: number, z: number) => {
    const h = half[y]?.[x] ?? 0;
    return z >= -h && z < h;
  };
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const faces = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  ] as const;
  const linear = (c: number) => (c / 255) ** 2.2;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const h = half[y]![x]!;
      const color = (BUNNY_COLORS[BUNNY[y]![x]!] ?? [0, 0, 0]).map((c) => Math.max(0.012, linear(c)));
      for (let z = -h; z < h; z++) {
        for (const [nx, ny, nz] of faces) {
          if (filled(x + nx, y - ny, z + nz)) continue;
          // The face's two edges, turned so that they and the normal are right-handed.
          const u = [Math.abs(ny) + Math.abs(nz), 0, 0].map((v, i) => (nx ? (i === 1 ? 1 : 0) : v));
          const n = [nx, ny, nz];
          const v = [n[1]! * u[2]! - n[2]! * u[1]!, n[2]! * u[0]! - n[0]! * u[2]!, n[0]! * u[1]! - n[1]! * u[0]!];
          const centre = [x - columns / 2 + 0.5 + nx / 2, rows - 1 - y + 0.5 + ny / 2, z + 0.5 + nz / 2];
          const base = positions.length / 3;
          for (const [a, b] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]] as const) {
            for (let i = 0; i < 3; i++) positions.push((centre[i]! + u[i]! * a + v[i]! * b) * s);
            normals.push(nx, ny, nz);
            colors.push(color[0]!, color[1]!, color[2]!, 1);
          }
          indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
        }
      }
    }
  }
  return new Geometry3D({
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array((positions.length / 3) * 2),
    ...(colored ? { colors: new Float32Array(colors) } : {}),
    indices: new Uint32Array(indices),
  });
}
