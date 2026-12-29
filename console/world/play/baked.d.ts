// What ../pack writes for a script, and what a game's own modules are to the type checker.
declare module "@baked/world.json" {
  interface Reach { ground: number[]; things: number[] }
  const world: {
    title: string; fps: number; far: number; piece: number; tile: number; around: number; length: number; anchors: number[];
    reach: Reach & { water: number; dense: Reach & { late: number } }; dense: number[][]; behind: { open: number; dense: number };
    skies: { every: number; count: number }; sites: number[][]; siteReach: number; sun: number[]; haze: number;
    meter: { rows: number; views: number; exposure: number; shoulder: number; grain: number };
  };
  export default world;
}
declare module "@baked/bodies.json" { const bodies: { models: string[]; rest: Record<string, Record<string, number[]>> }; export default bodies }
declare module "@baked/sounds.json" { const sounds: { names: string[]; shape: number[][] }; export default sounds }
declare module "@baked/letters.json" { const letters: { advance: number[] }; export default letters }
declare module "node:wasi" {
  export function frame(fn: (dt: number, buttons: number, lx: number, ly: number, rx: number, ry: number) => void): void;
  export function submit(channel: number, data: ArrayBufferView, count: number): void;
  export function receive(channel: number, into: ArrayBufferView): number;
  export function load(name: string, into: Uint8Array): number;
  export function size(name: string): number;
  export function log(text: string): void;
}
declare module "*.mjs" { export const facts: any, bake: any, stills: any, pack: any }
declare module "@game/*" { export const Roll: any, follow: any, way: any }
