// Noise to displace with. All are pure functions of a point: the same everywhere, on every machine.

const hash = (x: number, y: number, z: number, seed: number) => {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b);
  h = Math.imul(h ^ h >>> 15, 0x2c1b3c6d);
  h = Math.imul(h ^ h >>> 12, 0x297a2d39);
  return ((h ^ h >>> 15) >>> 0) / 4294967296;
};
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/** Smooth noise from -1 to 1 with features about one unit wide. */
export function noise(x: number, y: number, z: number, seed = 0): number {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), u = fade(x - i), v = fade(y - j), w = fade(z - k);
  const h = (a: number, b: number, c: number) => hash(i + a, j + b, k + c, seed);
  const row = (b: number, c: number) => { const p = h(0, b, c); return p + (h(1, b, c) - p) * u; };
  const a = row(0, 0) + (row(1, 0) - row(0, 0)) * v, b = row(0, 1) + (row(1, 1) - row(0, 1)) * v;
  return (a + (b - a) * w) * 2 - 1;
}
/** `noise` at falling scales: -1 to 1. */
export function fractal(x: number, y: number, z: number, octaves = 4, seed = 0): number {
  let sum = 0, most = 0;
  for (let i = 0, a = 1, f = 1; i < octaves; i++, a *= 0.5, f *= 2.03) { sum += a * noise(x * f, y * f, z * f, seed + i); most += a; }
  return sum / most;
}
/** Distance to the nearest of scattered points, and to the second: cracks, pebbles, chips. */
export function cells(x: number, y: number, z: number, seed = 0): [number, number] {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  let a = 9, b = 9;
  for (let c = 0; c < 27; c++) {
    const p = i + c % 3 - 1, q = j + (c / 3 | 0) % 3 - 1, r = k + (c / 9 | 0) - 1;
    const d = Math.hypot(p + hash(p, q, r, seed) - x, q + hash(p, q, r, seed + 1) - y, r + hash(p, q, r, seed + 2) - z);
    if (d < a) { b = a; a = d; } else if (d < b) b = d;
  }
  return [a, b];
}
